# 用差分探针揭开网关对工具调用的隐性改写

OpenAI、Anthropic、Gemini 三家的工具调用协议在四个维度上互不兼容。第一是参数载体：OpenAI 的 `arguments` 是 JSON **字符串**，Anthropic 的 `input` 和 Gemini 的 `args` 是 JSON **对象**。第二是调用控制：`tool_choice` 有三套枚举，而 Gemini 根本无法关闭并行调用。第三是结束信号：分别是 `tool_calls`、`tool_use`，以及 Gemini 那个没有工具专用值的 `STOP`。第四是推理状态回放：分别依赖 `encrypted_content`、`signature` 和 `thoughtSignature`。任何网关做转换，都得在这四处取舍，这些取舍也就成了黑盒检测器最可靠的指纹来源。最危险的偏差不是报错，而是"本该失败却成功了"。CLIProxyAPI 和 LiteLLM 在 Gemini 签名缺失时会注入 `skip_thought_signature_validator` 之类的占位值。CLIProxyAPI 还会把非法 `arguments` 静默改成 `{}`，把 `parallel_tool_calls:false` 映射成 Gemini 的 `NONE`（等于禁用全部工具），schema 不被接受时就退化成 system 提示词。JSON Schema 有四种失败行为：400 拒绝（OpenAI strict、Anthropic）、服务端静默剥离（Gemini、llama.cpp）、照单接受但约束不严（XGrammar），以及网关特有的降级（退成提示词或 tool-forcing）。所以拿到合法 JSON，并不能证明上游真的做了约束解码。2026 年下半年还有一串协议变化：GPT-6 Astra 只能在 Responses 上调工具；Claude Opus 5.5、Sonnet 5.5 等模型拒绝强制 `tool_choice`；Anthropic 发布了 API 版本 `2026-10-21`；Gemini 2.5 自 2026-12-01 起自动路由到 3.x。这些变化会让基线快速漂移。基于以上发现，检测器的核心应该是字段级差分：同一语义的请求，经网关发一次，直连原厂发一次，再逐字段比较。它有两种模式：实测模式验证只有真实上游才会执行的校验，mock 上游模式以零 token 成本、确定性地捕获请求改写和响应转换。"应失败探针"在设计里是一等公民。现有工具（llm-comply、CompatCanary、Open Responses compliance、api-relay-audit）都不做跨协议差分，这正是检测器的定位。

> 方法说明：本报告基于 2026-11-26 抓取的原厂文档、SDK 源码和网关源码笔记。抓取工具会先对页面做摘要，文中引用的字段名、枚举值和错误串，在写成断言前都应再对照 `openai/openai-openapi` 的 `openapi.yaml`、各 SDK 类型源码或原始 `.md` 页面核对一遍。文档中出现的 GPT-6 Astra、Claude Opus 5.5、Gemini 4 等模型名均按页面原样记录。

## 三家原厂在工具调用上有四处结构性分歧

### 请求侧：同一个"强制调用"有三种写法

OpenAI Chat Completions 的函数工具是嵌套写法：`{"type":"function","function":{name, description, parameters, strict}}`，其中 **`strict` 默认 `false`**。另有 `type:"custom"` 自由文本工具，其 `format` 可以是 `lark` 或 `regex` grammar。`tool_choice` 接受这几种值：`none|auto|required`、`allowed_tools`、嵌套具名的 `{"type":"function","function":{"name":…}}`，以及具名 custom。**`parallel_tool_calls` 默认 `true`**，`functions` 和 `function_call` 已弃用 ([OpenAI Chat Completions API ref](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create))。

Responses API 换成了扁平写法 `{"type":"function","name":…,"parameters":…,"strict":…}`，默认行为也不同。省略 `strict` 时，服务端会尝试把 schema 规范化为 strict；做不到就回落为非 strict，并在回显的工具上标出 `strict:false`。显式写 `strict:true` 但 schema 不合规，请求会被拒绝。Responses 的具名 `tool_choice` 同样是扁平的 `{"type":"function","name":"get_weather"}`。`allowed_tools` 的设计目的是保持完整工具列表不变，以利于 prompt caching ([OpenAI Function calling guide](https://developers.openai.com/api/docs/guides/function-calling))。

对网关诊断特别有用的一条是：**GPT-6 Astra 与 GPT-6.1 Sol 只能通过 Responses API 做工具调用** ([OpenAI Function calling guide](https://developers.openai.com/api/docs/guides/function-calling); [OpenAI Reasoning guide](https://developers.openai.com/api/docs/guides/reasoning))。如果某个网关在 Chat 入站上对这两个模型返回了正常的 `tool_calls`，那它要么在背后做了 Chat→Responses 转换，要么后端根本不是官方。

Anthropic 的用户工具写作 `{name, description?, input_schema, …}`。`name` 必须匹配 **`^[a-zA-Z0-9_-]{1,128}$`**，`input_schema` 的顶层 `type` 必须是 `"object"`。可选字段有 `type:"custom"`、`strict`、`cache_control`、`defer_loading`、`allowed_callers`、`input_examples` 和 `eager_input_streaming` ([Claude Create a Message](https://platform.claude.com/docs/en/api/messages/create); [Claude Define tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools))。

Anthropic 自带的工具靠带日期的 `type` 区分版本，例如 `web_search_20260318`、`code_execution_20260521`、`text_editor_20250728`。`bash_20250124` 的名字固定为 `"bash"`，也不接受 `input_schema`。`computer_toolset_20260801` 和 `browser_toolset_20260801` 这类 toolset 拒绝 `strict:true`，也拒绝针对它们的具名 `tool_choice` ([Claude Tool reference](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference))。

Anthropic 的 `tool_choice` 是一个带标签的对象，取值为 `auto|any|tool(+name)|none`。**`disable_parallel_tool_use` 写在 `tool_choice` 内部，不是顶层参数**。它为 `true` 时，`auto` 表示至多调用一次，`any`/`tool` 表示恰好调用一次 ([Claude Create a Message](https://platform.claude.com/docs/en/api/messages/create); [Claude Parallel tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use))。

2026 年 Anthropic 有两处关键变化。其一，**Fable 5.1/5.2、Mythos 5.1/5.2、Opus 5.5、Sonnet 5.5 对 `any` 和 `tool` 一律返回 400**，消息固定为 `tool_choice: type "tool" and "any" are not supported for this model.`，token counting 端点同样如此 ([Claude Errors](https://platform.claude.com/docs/en/api/errors))。其二，手动 extended thinking（`thinking.type:"enabled"`）下本来就只允许 `auto` 和 `none`。adaptive 模式下的强制调用会跳过思考，响应直接以工具调用开头 ([Claude Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking))。

Gemini 的工具写在 `tools[].functionDeclarations[]` 中，参数用 `parameters`（OpenAPI 子集 `Schema`）或 `parametersJsonSchema`（JSON Schema），**两者互斥**。名称允许 `[a-zA-Z0-9_.:-]`，最长 128。同一个 `Tool` 对象上还有 `googleSearch`、`codeExecution`、`urlContext` 等内置工具字段 ([Gemini generateContent API ref](https://aistudio.google.com/api-reference/generate-content.md))。

控制调用的是 `toolConfig.functionCallingConfig.mode`，取值为 `AUTO|ANY|NONE|VALIDATED`。`allowedFunctionNames` 只应与 `ANY` 或 `VALIDATED` 一起用。只有函数声明时默认是 `AUTO`；同时启用了内置工具或结构化输出时，默认变成 **`VALIDATED`** ([Gemini generateContent method ref](https://aistudio.google.com/api-reference/generate-content/generate-content.md); [Gemini Function calling](https://aistudio.google.com/docs/function-calling.md?generate-content=true))。**Gemini 没有任何等价于 `parallel_tool_calls:false` 的开关**，网关只能自己截断，或者干脆忽略。

还有一个容易漏掉的背景：AI Studio 文档的默认页面已经切到 Interactions API（`steps`、`function_call`、`function_result`）。`generateContent` 被标为 legacy ([Gemini llms.txt](https://aistudio.google.com/llms.txt))。检测器需要把这两套 Gemini 原生协议分开对待。

| 维度 | OpenAI Chat | OpenAI Responses | Anthropic Messages | Gemini generateContent |
|---|---|---|---|---|
| 工具声明 | `tools[].function{…}`（嵌套） | `tools[]{type,name,…}`（扁平） | `tools[]{name,input_schema}` | `tools[].functionDeclarations[]` |
| 名称约束 | 本次未在文档中核实 | 同左 | `^[a-zA-Z0-9_-]{1,128}$` | `[a-zA-Z0-9_.:-]`，≤128 |
| strict 默认 | `false` | 尝试规范化为 strict | 关；`strict:true` 开 | 无 strict 字段，`VALIDATED` 做约束解码 |
| 强制调用 | `required` / 嵌套具名 | `required` / 扁平具名 | `any` / `tool`（部分 2026 模型 400） | `ANY` + `allowedFunctionNames` |
| 禁止并行 | 顶层 `parallel_tool_calls:false` | 同左 | `tool_choice.disable_parallel_tool_use` | 无 |
| 调用载体 | `message.tool_calls[]` | `function_call` output item | `tool_use` content block | `functionCall` part |
| 调用 id | `tool_calls[].id` | `id`（`fc_…`）与 `call_id`（`call_…`）分离 | `toolu_…`（pattern `^[a-zA-Z0-9_-]+$`） | 可选 `id` |
| 参数类型 | JSON 字符串 | JSON 字符串 | 对象 | 对象 |
| 结束信号 | `finish_reason:"tool_calls"` | output items + `status` | `stop_reason:"tool_use"` | 无工具专用值 |
| 结果回传 | `role:"tool"` + `tool_call_id` | `function_call_output` + `call_id` | user 消息里的 `tool_result`（必须排最前） | `role:"user"` 的 `functionResponse`（`response` 必须是对象） |
| 流式参数 | `delta.tool_calls[].function.arguments` 片段 | `response.function_call_arguments.delta` | `input_json_delta.partial_json` | 默认整块下发；Vertex 预览 `partialArgs` |
| 错误信封 | `{"error":{message,type,param,code}}` | 同左 | `{"type":"error","error":{type,message},"request_id"}` | `{"error":{code,message,status,details}}` |

### 响应侧：arguments 是字符串还是对象，决定了转换层的第一道坑

OpenAI Chat 的 `message` 包含 `content`（string|null）、`refusal`、`tool_calls[]` 等字段。函数型调用的形状是 `{id, type:"function", function:{name, arguments}}`，custom 型是 `{id, type:"custom", custom:{name, input}}`。`finish_reason` 的枚举是 `stop|length|tool_calls|content_filter|function_call` ([OpenAI Chat Completions API ref](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create))。SDK 类型注释明确提醒：**`arguments` 可能是无效 JSON，也可能含有 schema 之外的参数** ([openai-python chat_completion_chunk.py](https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/chat/chat_completion_chunk.py))。

Responses 的输出项写作 `{"id":"fc_…","call_id":"call_…","type":"function_call","name":…,"arguments":"…"}`。回传时用 `{"type":"function_call_output","call_id":…,"output":…}`，按 `call_id` 配对 ([OpenAI Function calling guide](https://developers.openai.com/api/docs/guides/function-calling))。很多"Chat 转 Responses"网关会让 `id` 和 `call_id` 取同一个值，或者干脆丢掉 `fc_` 前缀。这是一个廉价但区分度很高的探针。

Anthropic 把调用放在 content block 里：`{"type":"tool_use","id":"toolu_…","name":…,"input":{…}}`。`stop_reason` 恰好有七个取值：`end_turn`、`max_tokens`、`stop_sequence`、`tool_use`、`pause_turn`、`refusal`、`model_context_window_exceeded`。非流式响应里它总是非空。`stop_details` 只在 `refusal` 时有值，拒绝本身返回的是 HTTP 200 ([Claude Create a Message](https://platform.claude.com/docs/en/api/messages/create))。服务端工具会发出 `server_tool_use`（id 前缀 `srvtoolu_`），随后跟一个带类型的 `*_tool_result` 块 ([Claude Server tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools))。`pause_turn` 表示服务端工具循环达到了迭代上限（默认 10 次），客户端要原样回发 assistant 内容才能继续 ([Claude Stop reasons](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons))。

Anthropic 回传结果的规则比 OpenAI 严格得多，也正因为严格，很适合用来做探针。**所有 `tool_result` 必须放在紧跟在 assistant 消息之后的那一条 user 消息里，而且必须排在 content 数组最前面**。违反时返回 400，错误信息包含 `` `tool_use` ids were found without `tool_result` blocks immediately after `` ([Claude Handle tool calls](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls); [Claude Stop reasons](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons))。

把 OpenAI 的 `role:"tool"` 消息逐条翻译成 Anthropic 格式时，转换层必须做好几件事：把多条结果合并进同一条 user 消息，保住 `is_error`，并且不要把图片结果压扁成文本。

Gemini 的调用写作 `functionCall:{id?, name, args:{…}}`，其中 `id` 可选，文档示例里是短十六进制串 `8f2b1a3c`。结果回传用 `role:"user"` 的 `functionResponse:{id, name, response:{…}}`，**`response` 必须是对象**。Gemini 3+ 的多模态结果放在 `functionResponse.parts[]` 里 ([Gemini Function calling](https://aistudio.google.com/docs/function-calling.md?generate-content=true); [Gemini generateContent method ref](https://aistudio.google.com/api-reference/generate-content/generate-content.md))。

Vertex 文档还补充了一点：**Gemini 3+ 在 `v1beta1` 上能按 `id` 匹配，在 `v1` 上退回按名称加顺序匹配** ([Vertex function calling](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/function-calling))。AI Studio 文档里有一处自相矛盾：它一边说按 `id` 映射，一边又要求"按请求顺序回传"。

Gemini 的 `FinishReason` 没有专门表示"工具调用"的值。网关要输出 OpenAI 格式，就必须自己合成 `finish_reason:"tool_calls"`。与此同时，Gemini 有一批 OpenAI 那边没有对应物的值，比如 `MALFORMED_FUNCTION_CALL`、`UNEXPECTED_TOOL_CALL`、`TOO_MANY_TOOL_CALLS`、`MISSING_THOUGHT_SIGNATURE`，还有新增的 `CONTINUATION` ([Gemini generateContent API ref](https://aistudio.google.com/api-reference/generate-content.md))。网关怎么呈现这些值，是一个很好的黑盒区分点。

字符串和对象之间的互转会带来实际故障。从 OpenAI 转到对象型上游时，转换层必须解析 `arguments`，遇到非法 JSON 就面临选择：报错，还是吞掉。CLIProxyAPI 选择一律变成 `"{}"` ([CLIProxyAPI claude_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/claude/openai/chat-completions/claude_openai_request.go))。而有报告指出，LiteLLM 对 Anthropic 解析 arguments 时，一次非法参数就会破坏整个会话 ([openai-agents-python #1147](https://github.com/openai/openai-agents-python/issues/1147))。反方向上，Ollama 原生接口的 `arguments` 本身就是对象；"Am I OpenAI Compatible" 的矩阵也把 Ollama 返回非字符串 `arguments` 标成了警告项 ([Ollama tool calling](https://docs.ollama.com/capabilities/tool-calling); [Am I OpenAI Compatible matrix](https://heiervang-technologies.github.io/am-i-openai-compatible/compatibility-matrix/))。

### 流式：三套互不兼容的事件语法

**OpenAI Chat。** 流式 chunk 的 `object` 为 `"chat.completion.chunk"`。在 `delta.tool_calls[]` 的每个元素里，**只有 `index` 是必有字段**，`id`、`type`、`function.name` 和 `function.arguments` 都是 Optional。开启 `stream_options.include_usage` 后，`[DONE]` 之前会多出一个 chunk，它的 `choices` 为空数组，并携带总 usage；其余 chunk 的 `usage` 都是 `null`。此外，**`obfuscation` 抗侧信道填充字段默认开启** ([openai-python chat_completion_chunk.py](https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/chat/chat_completion_chunk.py); [OpenAI Chat Completions API ref](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create))。所以，如果网关的输出完全没有 `obfuscation`，这是一个弱信号。之所以弱，是因为客户端也可以主动把它关掉。

需要注意，官方页面并没有给出 Chat 流式 `tool_calls` 的原文示例。常说的"首帧带 id/name、后续帧只带参数片段"这一序列，应当用直连基线实测确定，不能硬编码。

**OpenAI Responses。** 流事件以 `type` 作判别字段，SDK 中共有 59 种。函数调用的官方序列是：`response.output_item.added`（此时 item 的 `arguments` 为 `""`），然后是若干个 `response.function_call_arguments.delta`，接着是带完整参数的 `response.function_call_arguments.done`，最后是 `response.output_item.done` ([OpenAI Function calling guide](https://developers.openai.com/api/docs/guides/function-calling); [openai-python response_stream_event.py](https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/responses/response_stream_event.py))。

**Anthropic Messages。** 事件顺序是：`message_start`（content 为空，`stop_reason:null`），然后对每个块依次发 `content_block_start`、N 个 `content_block_delta` 和 `content_block_stop`，再发 `message_delta`（携带 `stop_reason` 和**累计** usage），最后是 `message_stop`。`ping` 和 `error` 可以出现在任意位置，客户端必须忽略未知事件。工具块的 `content_block_start` 携带占位符 `input:{}`，**第一个 `input_json_delta` 的 `partial_json` 是空串**，文档说明这种类型错配是有意为之。默认情况下，API 会把每个键值缓冲完整后再分片下发 ([Claude Streaming messages](https://platform.claude.com/docs/en/build-with-claude/streaming); [Claude Fine-grained tool streaming](https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming))。

在 Anthropic 流式里有两点值得单独说明。第一，因为 usage 是累计值，如果中转层把各次 `message_delta` 的 usage 加总，就会重复计数。第二，对单个工具设置 `eager_input_streaming:true`，会取消缓冲和校验，拼出来的 JSON 可能不完整甚至非法。

**Gemini。** `streamGenerateContent?alt=sse` 的每个 SSE 事件都是一个部分 `GenerateContentResponse`。函数调用默认整块下发。Vertex 上的 Gemini 3+ 提供预览开关 `streamFunctionCallArguments:true`，开启后会流出 `partialArgs[]`，其中带 `jsonPath` 和带类型的值，并用 `willContinue` 标记未完 ([Vertex function calling](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/function-calling))。签名可能出现在一个文本为空的 part 里 ([Gemini Thought signatures](https://aistudio.google.com/docs/thought-signatures.md?generate-content=true))。这意味着，网关如果把 Gemini 整块下发的调用"伪装"成 OpenAI 式的细粒度分片，或者丢弃空文本 part，都可以通过流式语法检测出来。

### 错误与 usage：信封形状本身就是来源指纹

三家的错误信封形状完全不同：

| 厂商 | 错误信封 | 典型 400 | 特有点 |
|---|---|---|---|
| OpenAI | `{"error":{"message","type","param","code"}}` | 不合法 schema 返回 400，`code:"invalid_json_schema"` | 429/503 应遵循 `Retry-After` |
| Anthropic | `{"type":"error","error":{"type","message"},"request_id":"req_…"}` | `invalid_request_error` | **529 `overloaded_error`** 为其独有；流中出错表现为 `event: error` |
| Gemini | `{"error":{"code","message","status","details"}}` | `status` 为大写字符串，如 `INVALID_ARGUMENT` | 另有 `FAILED_PRECONDITION`，以及 499 `CANCELLED` |

来源：[OpenAI Error codes](https://developers.openai.com/api/docs/guides/error-codes)、[OpenAI Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs)、[Claude Errors](https://platform.claude.com/docs/en/api/errors)、[Gemini API errors](https://aistudio.google.com/docs/api-errors.md?generate-content=true)。

所以，如果在原生 Anthropic 路由上返回的是 OpenAI 形状的 `{"error":{"type","param"}}`，或者 Anthropic 错误里缺少 `request_id`，基本可以断定中间有一层转换。

usage 字段同样带有时代和来源特征。OpenAI Responses 的 `input_tokens_details` 和 `output_tokens_details` 是必有字段，2026 年还新增了 `cache_write_tokens` ([openai-python response_usage.py](https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/responses/response_usage.py))。Anthropic 的 usage 包含 `cache_creation.{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}`、`output_tokens_details.thinking_tokens`、`service_tier` 和 `speed` ([Claude Create a Message](https://platform.claude.com/docs/en/api/messages/create))。Gemini 的 `usageMetadata` 包含 `thoughtsTokenCount` 和 `toolUsePromptTokenCount` ([Gemini generateContent API ref](https://aistudio.google.com/api-reference/generate-content.md))。

Anthropic 还公开了每个模型的"工具系统提示"开销。例如 Opus 5 在 `auto`/`none` 下是 286 token，在 `any`/`tool` 下是 406 token；Opus 4.7 分别是 675 和 804 ([Claude Pricing](https://platform.claude.com/docs/en/about-claude/pricing))。`count_tokens` 端点接受与 Messages 相同的请求体，而且免费 ([Claude Token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting))。把这两点结合起来，就能用"加一个工具前后的 token 差值"去识别网关是否换了模型，或者在请求里注入了隐藏提示。

## 推理状态回放是最脆弱的兼容面，占位签名把 400 变成了静默降级

三家都要求在多轮工具循环中原样回放推理状态，只是载体各不相同，而这些载体恰恰是最容易在协议往返中丢失的。

**OpenAI Responses。** 推理模型做函数调用时，必须把与调用一同返回的 reasoning item（`{"id":"rs_…","type":"reasoning","summary":[…]}`）随工具输出一起回传，或者使用 `previous_response_id`。在 `store:false` 或零数据保留（ZDR）模式下，reasoning item 默认就带有 `encrypted_content`。持久化的推理只能在同一模型家族内复用 ([OpenAI Reasoning guide](https://developers.openai.com/api/docs/guides/reasoning))。

**Anthropic。** thinking 块的形状是 `{type:"thinking", thinking, signature}` 或 `{type:"redacted_thinking", data}`，回传时必须完整且未经修改，**连 `redacted_thinking` 也不能丢**。只按 `type == "thinking"` 过滤会破坏协议 ([Claude Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking))。被修改时，错误信息为 `` `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified ``。新模型还会把 thinking 块绑定到具体会话，跨会话复用会报 `` Invalid `signature` in `thinking` block. The block is bound to a different conversation. `` ([Claude Errors](https://platform.claude.com/docs/en/api/errors))。

**Gemini。** Gemini 的规则最细，也最常被网关破坏。在 Gemini 3 和 4 上，签名 `thoughtSignature` 挂在**每个模型步骤的第一个 `functionCall` part** 上，作为同一 part 的兄弟字段。并行调用时，只有第一个 part 带签名。**回传是强制的**：校验范围是"当前 turn"，即从最近一条含普通文本的 user 消息开始算起；在任一步骤中漏掉签名都会返回 400。错误形如 "Function call `FC1` in the `1.` content block is missing a `thought_signature`"。并行历史必须排成 FC1+签名、FC2、FR1、FR2；交错排成 FC1、FR1、FC2、FR2 同样会得到 400。Gemini 2.5 上回传签名则是可选的 ([Gemini Thought signatures](https://aistudio.google.com/docs/thought-signatures.md?generate-content=true))。

官方也公开了两个绕过校验的占位值：**`"context_engineering_is_the_way_to_go"` 和 `"skip_thought_signature_validator"`**。它们只用于注入自造的调用记录，或从其他模型迁移历史 ([Gemini Thought signatures](https://aistudio.google.com/docs/thought-signatures.md?generate-content=true))。在 OpenAI 兼容层上，签名位于 `tool_calls[i].extra_content.google.thought_signature` ([Vertex OpenAI overview](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/overview))。剥离未知字段的客户端会在下一轮收到 400。

网关对这些载体的处理方式各不相同，其中至少两家把"硬失败"变成了"软降级"：

- **CLIProxyAPI**（OpenAI→Gemini 路径）：它会依次从 `extra_content.google.thought_signature`、`function.extra_content.google.thought_signature`、`thoughtSignature`、`thought_signature` 四个位置读取签名。**读不到时直接填入 `"skip_thought_signature_validator"`** ([CLIProxyAPI gemini_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/gemini/openai/chat-completions/gemini_openai_request.go))。在它的 OpenAI→Claude 兼容模式下，`reasoning_content` 会被转成 `signature` 为空的 `thinking` 块 ([CLIProxyAPI claude_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/claude/openai/chat-completions/claude_openai_request.go))。
- **LiteLLM**：默认把 Gemini 签名拼进 tool call id，形如 `call_123__thought__<sig>`，另在 `provider_specific_fields.thought_signature` 存一份。客户端只回传短 id 时，它会注入占位签名，并在文档中承认 "the model loses the reasoning that the real signature carried" ([LiteLLM Gemini docs](https://docs.litellm.ai/docs/providers/gemini))。
- **OpenRouter**：用 `reasoning_details[]` 统一承载推理信息，类型有 `reasoning.summary`、`reasoning.encrypted`、`reasoning.text`（带 `signature`），`format` 取值如 `anthropic-claude-v1`、`google-gemini-v1`。它要求回传时连续推理块的顺序必须与原始输出一致 ([OpenRouter reasoning tokens](https://openrouter.ai/docs/use-cases/reasoning-tokens))。不过，论坛上有用户报告经 OpenRouter 调 Gemini 3 时出现 "Thought signature is not valid" ([Google AI forum, secondary](https://discuss.ai.google.dev/t/gemini-3-thought-signature-is-not-valid-cant-do-multi-turn-tool-calling/119360))。claude-code-router 也有因缺签名而 400 的 issue ([claude-code-router #1032](https://github.com/musistudio/claude-code-router/issues/1032))。

这里有一个关键推论。占位签名让一个本该返回 400 的请求成功了，但模型在这一步失去了之前的推理上下文。客户端看到的是"能用，但多轮工具调用变笨了"，这类问题最难排查。所以检测器必须包含**负向探针**：故意删掉签名、篡改签名、打乱并行回传顺序，然后断定官方基线返回 400，再检查网关是否仍然返回 200。在 mock 上游模式下还可以做得更直接：mock 下发一个随机签名，在下一轮检查网关是否逐字节原样回传，或者偷偷换成了占位值。

推理字段在开源栈中也发生了分裂。vLLM 已把 `reasoning_content` 迁到 `reasoning`，并警告旧客户端可能"静默读到空的 `reasoning_content`" ([vLLM reasoning outputs](https://docs.vllm.ai/en/latest/features/reasoning_outputs/))。llama.cpp 用 `--reasoning-format deepseek` 输出 `reasoning_content` ([llama.cpp server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md))。Ollama 原生接口用 `message.thinking` ([Ollama tool calling](https://docs.ollama.com/capabilities/tool-calling))。gpt-oss 的验证指南则建议 Chat Completions 用 `reasoning`，而不是 `reasoning_content`，以兼容 Agents SDK ([gpt-oss verifying implementations](https://developers.openai.com/cookbook/articles/gpt-oss/verifying-implementations))。一个响应里出现的是 `reasoning`、`reasoning_content`、`thinking`、`reasoning_details`、`thinking_blocks`，还是在 `content` 里夹着 `<think>`，本身就是一个可靠的后端或网关指纹。

## JSON Schema 兼容有四种失败行为，返回合法 JSON 不等于做了约束解码

### 三家请求形状与硬限制

**OpenAI。** Chat 用 `response_format:{type:"json_schema", json_schema:{name, description?, schema, strict}}`，其中 `strict` 默认 `false`，`name` 最长 64。Responses 用扁平的 `text:{format:{type:"json_schema", name, schema, strict}}` ([OpenAI Chat Completions API ref](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create); [OpenAI Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs))。strict 子集有几条硬规则：根必须是 object 且不能是 `anyOf`；所有字段都必须列入 `required`，可选字段用 `["string","null"]` 表达；每个 object 都必须写 `additionalProperties:false`。支持 `$defs`/`$ref` 和递归。不支持 `allOf`、`not`、`if/then/else`、`dependentRequired`、`dependentSchemas`。数量上限是：总共 **5000 个属性、10 层嵌套、1000 个 enum 值、120,000 字符**。不合规时返回 400 `invalid_json_schema`。旧的 `json_object` 模式要求上下文里出现"JSON"字样，否则直接报错 ([OpenAI Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs))。

**Anthropic。** 用 `output_config:{format:{type:"json_schema", schema}}`，**这里没有 `name` 和 `strict` 字段**，JSON 以文本块形式返回。工具上的 `strict:true` 共用同一套限制。2026-01-29 起该功能 GA，旧参数 `output_format` 必须带 `structured-outputs-2025-11-13` header，否则返回 400 ([Claude Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs); [Claude Release notes](https://platform.claude.com/docs/en/release-notes/overview))。Anthropic 的子集与 OpenAI 有几处正好相反：**不支持递归**，**不支持数值和字符串长度约束**，`minItems` 只能取 0 或 1；**支持 `allOf`（有限制）和 `uri` 格式**。它的上限按"每请求预算"计算：**20 个 strict 工具、24 个可选参数、16 个联合类型参数**，编译超时 180 秒，超出时返回 "Schema is too complex for compilation."。编译好的 grammar 会缓存 24 小时；只改 `name` 或 `description` 不会让缓存失效 ([Claude Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs))。

**Gemini。** 有两条通道。一条是 `responseSchema`，使用 OpenAPI 风格的 `Schema` proto（大写 `Type`、`nullable`、`propertyOrdering`）；另一条是 `responseJsonSchema`，使用真正的 JSON Schema 子集，配合 `responseMimeType:"application/json"` 或 `text/x.enum`。在 `responseJsonSchema` 里，**`minLength`/`maxLength`、`minProperties`/`maxProperties`、`uniqueItems`、`contains` 会"在请求规范化时被自动剥离并忽略，而不是报错"**，`minItems`/`maxItems` 则会被强制执行。schema 过于复杂时返回 `400 INVALID_ARGUMENT` ([Gemini Structured output](https://aistudio.google.com/docs/structured-output); [Gemini Structured output, generateContent](https://aistudio.google.com/docs/structured-output.md?generate-content=true))。Vertex 也明确说明，遇到不支持的字段时请求不会失败，字段会被忽略 ([Vertex Structured output](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/control-generated-output))。

### 关键字支持矩阵

图例：E = 接受并以约束解码执行；I = 接受但服务端静默忽略；R = 400 拒绝；? = 文档未说明，需要实测。

| 关键字 | OpenAI strict | Anthropic strict / JSON outputs | Gemini `responseJsonSchema` | llguidance | llama.cpp | XGrammar（经 vLLM） |
|---|---|---|---|---|---|---|
| type 数组 `["string","null"]` | E | E（计入 16 个联合参数的上限） | E | E | ? | ? |
| `enum` | E（总计 ≤1000） | E（仅原始类型；大小写不保证） | E | E | E | 接受但约束不严 |
| `const` | ? | E | 不支持（Vercel SDK 改写为 `enum`） | E | ? | 接受但约束不严 |
| `anyOf` | E（不可在根） | E（不可与 `type`/`properties` 同级） | E | E | E（不可与 `properties` 混用） | E |
| `oneOf` | ? | R | ? | 部分支持 | E（同上限制） | 当作 anyOf 处理 |
| `allOf` | R | E（有限制） | ? | E | ? | 多分支被 R |
| `not` | R | R | ? | ? | 静默跳过 | 接受但约束不严 |
| 递归 `$ref` | E | R | E（递归引用需可空） | ? | 嵌套局部引用有缺陷 | E |
| `additionalProperties:true` 或 schema | R | R | E | E | 默认 false | 接受但约束不严 |
| `pattern` | E | E（不支持回溯引用和环视） | ? | E | E（必须写 `^…$`） | E（不可与长度约束同用） |
| `minLength`/`maxLength` | ? | R | I | E | E | E |
| `minimum`/`maximum` | E | R | E | E | 仅 integer | E |
| `multipleOf` | E | R | ? | E | ? | R |
| `minItems`/`maxItems` | E | 仅允许 `minItems` 0/1 | E | E | E | E |
| `uniqueItems` | ? | R | I | ? | 不支持 | R |
| `prefixItems` | ? | ? | E | E | 有缺陷 | 接受但约束不严 |
| `if/then/else` | R | ? | ? | ? | 不支持 | 接受但约束不严 |
| `format` | 9 种（不含 `uri`） | 10 种（含 `uri`） | `date-time`、`date`、`time` | 10 种 | 不含 `uri`、`email` | 有允许列表 |

来源：[OpenAI Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs)、[Claude Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)、[Gemini Structured output](https://aistudio.google.com/docs/structured-output)、[Vercel sanitize-response-json-schema.ts](https://raw.githubusercontent.com/vercel/ai/main/packages/google/src/sanitize-response-json-schema.ts)、[llguidance json_schema.md](https://github.com/guidance-ai/llguidance/blob/main/docs/json_schema.md)、[llama.cpp grammars README](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/grammars/README.md)、[vLLM xgrammar backend](https://docs.vllm.ai/en/stable/api/vllm/v1/structured_output/backend_xgrammar/)、[dottxt JSON Schema comparison](https://blog.dottxt.ai/json-schema-comparison.html)（后者由竞品厂商撰写，作二手参考）。

矩阵中"?"的位置并不意味着"不支持"。比如 OpenAI 对非 fine-tuned 模型的 `const`、`oneOf`、`minLength` 的态度，在支持列表和不支持列表里都没有出现，只能实测。

这张矩阵说明，跨厂商的安全交集非常窄，大致只有以下这些：对象作根，`type`（含 null），`properties`、`required`、`additionalProperties:false`，原始类型的 `enum`，`anyOf`，局部 `$ref`/`$defs`，`description`，`items`，以及 `date`/`time` 系列格式。

更重要的是失败方式的分歧，一共有四种：

1. **请求时 400**：OpenAI strict、Anthropic、llguidance 默认模式、vLLM 的 xgrammar 预检。
2. **服务端静默剥离**：Gemini 的长度和唯一性关键字、Vertex 的未知字段、llama.cpp 的不支持特性。
3. **接受但约束不足**：JSONSchemaBench 在 JSON Schema 官方测试集上统计到，XGrammar 有 **38 个类别出现约束不足**，Guidance 只有 1 个 ([JSONSchemaBench v3](https://arxiv.org/html/2501.10868v3))。
4. **网关特有的降级**：退化为提示词、改用 tool-forcing，或直接忽略。这一种在下文"网关如何处理 response_format"中详述。

光看"是否 400"，只能区分第一种和其他三种。要区分后三种，探针必须**诱导违规**，比如 `maxLength:3` 配上一个要求返回 20 字符的提示词，再统计输出的违规率。

还有两个语义层面的指纹。一是**属性顺序**：OpenAI 按 schema 定义顺序输出；Anthropic 先输出 required 属性，再输出可选属性 ([Claude Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs))；Vertex 在没有 `propertyOrdering` 时，非 Python SDK 路径按字母序输出且 required 在前 ([Vertex Structured output](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/control-generated-output))。二是 **Claude 的 enum 大小写不保证**：输出可能只在大写上与 enum 值不同，而且不报错、也没有特殊的 `stop_reason` ([Claude Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs))。用一组只有大小写差别的 enum 值做探针，就能识别背后是不是 Claude。

JSONSchemaBench 给出了一个有用的视角：API 的"合规率"高，是因为它们"只实现保守子集"，"覆盖率"其实很低。在 GitHub-Easy 数据集上，OpenAI 的覆盖率只有 0.29，Gemini 只有 0.07 ([JSONSchemaBench v3](https://arxiv.org/html/2501.10868v3))。不过这份数据早于 Anthropic 推出结构化输出，也早于 Gemini 在 2025 年 11 月扩展 JSON Schema 支持，所以 API 那几列已经过时。检测器正好可以把"覆盖率"（schema 是否被接受）和"合规率"（输出是否通过校验）作为两个独立指标，分别报告。

### SDK 与网关在发送前已经改写了 schema

客户端 SDK 本身就会改写 schema，所以检测器必须控制 SDK 变量，统一用原始 HTTP 发送。各家 SDK 的做法如下：

- **openai-python** 的 `to_strict_json_schema`：为每个 object 补上 `additionalProperties:false`，把 `required` 强制设为全部属性，内联带兄弟字段的 `$ref`，删掉 `default: None` ([openai-python _pydantic.py](https://raw.githubusercontent.com/openai/openai-python/main/src/openai/lib/_pydantic.py))。
- **anthropic-python** 的 `transform_schema`：反其道而行，**把 `oneOf` 改写成 `anyOf`**，把不支持的约束序列化进 `description`（例如 `{minimum: 1, maximum: 10}`），`required` 保持原样不动 ([anthropic-sdk-python _transform.py](https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/main/src/anthropic/lib/_parse/_transform.py))。
- **google-genai**：在 `Schema` 路径上内联 `$defs`，把 `type:null` 转成 `nullable:true`，把字符串 `const` 转成单值 `enum`。在非 Vertex 模式下，遇到 `additionalProperties` 会**直接在客户端抛 `ValueError`**；`*JsonSchema` 字段则原样透传 ([python-genai _transformers.py](https://raw.githubusercontent.com/googleapis/python-genai/main/google/genai/_transformers.py))。
- **LiteLLM**（发往 Gemini 时）：把 enum 中的空串替换为 `None`，把整数 enum 字符串化或直接删掉，并把 enum 总量压在 2000 字节以内 ([LiteLLM vertex_ai/common_utils.py](https://raw.githubusercontent.com/BerriAI/litellm/main/litellm/llms/vertex_ai/common_utils.py))。

同一个 Pydantic 模型经过不同的 SDK，会变成不同的 wire schema，可选字段的语义也随之不同。

网关在处理 `response_format` 时，也走出了三条不同的路线：

- **OpenRouter**：是否支持由 endpoint 决定，不由模型决定。只有设置 `require_parameters:true` 才能保证请求路由到支持该参数的 endpoint。官方也承认，有些 provider 会把 schema "当作强提示"。非流式请求可以启用 Response Healing 来修复坏掉的 JSON ([OpenRouter Structured outputs](https://openrouter.ai/docs/features/structured-outputs))。OpenRouter 的文档还有一处矛盾：总览页说不支持的参数会被忽略 ([OpenRouter API overview](https://openrouter.ai/docs/api/reference/overview))。
- **LiteLLM**：对 Sonnet 4.5+ 等新模型，它把 `response_format` 转成旧参数 `output_format`，并附带 beta header。对没有原生支持的老模型（Opus 4.1 及更早），它构造一个 `json_tool_call` 工具并强制调用 ([LiteLLM Anthropic docs](https://docs.litellm.ai/docs/providers/anthropic))。
- **CLIProxyAPI**（→Claude）：schema 通过检查时，它设置 `output_config.format`，但**同时追加一段描述格式的 system 块**；检查不通过时，**只追加 system 指令**，等于退化成提示词约束 ([CLIProxyAPI claude_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/claude/openai/chat-completions/claude_openai_request.go))。到了 Gemini 路径，它把 `json_schema.schema` 原样拷进 `responseJsonSchema`，**没有调用工具路径上用的那个 schema 清洗器** ([CLIProxyAPI gemini_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/gemini/openai/chat-completions/gemini_openai_request.go))。所以同一个关键字，放在 tools 里和放在 `response_format` 里，可能得到不同的结果。

原厂自家的兼容层也不是"无损翻译"。Anthropic 的 OpenAI SDK 兼容层**忽略 `tools[].function.strict`**，`response_format` **只接受 `json_schema` + `strict:true`**，`json_object` 和 `text` 都返回 400，`n` 必须为 1，也不返回 thinking ([Claude OpenAI SDK compatibility](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk))。

有一条推论值得网关维护者注意。过去常用的"用强制 `tool_choice` 模拟 JSON 模式"在 Opus 5.5、Sonnet 5.5、Fable 5.1+ 上已经失效，因为这些模型对强制调用一律返回 400。任何仍用 tool-forcing 实现结构化输出、或者把 OpenAI 的 `required` 直接映射成 `any` 的网关，在这些模型上都会报错。CLIProxyAPI 正是做了这种映射（`"required"`→`{"type":"any"}`）([CLIProxyAPI claude_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/claude/openai/chat-completions/claude_openai_request.go))。

## 开源推理框架靠"先生成后解析"，偏差集中在 tool_choice、并行默认值和字段名

几乎所有开源框架在 `tool_choice=auto` 时，都是先让模型自由生成，再用模型专属的文本解析器把 `<tool_call>` 一类标记转成 `tool_calls`。只有遇到 `required` 或具名 choice 时，才切换到 grammar 或 structural tag 约束解码。

### vLLM

vLLM 必须同时打开 `--enable-auto-tool-choice` 和 `--tool-call-parser`。没有加载 parser 时，连 `required` 和具名调用都会返回 **HTTP 400**。`required` 和具名调用通过结构化输出保证"可解析"，但不保证调用质量。`tool_choice:"none"` 时，**工具定义默认仍会注入 prompt**，除非加 `--exclude-tools-when-tool-choice-none` ([vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html))。

vLLM 是开源框架里少数认真对待 `strict` 的：只有 `strict:true` 的工具，或者设置了 `--tool-strict-level parameter`，参数 schema 才会被钉死。这个支持覆盖 Chat、Responses 和 Anthropic Messages 三个入口 ([vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html))。

vLLM 有几个模型相关的已知问题：Mistral 模板要求 9 位 tool id，vLLM 会截取 id 的最后 9 位；Mistral Tekken v11+ 上，`required` **并不保证一定产生调用**；Llama 3 会把数组序列化成字符串；`hf` parser 在流式时整块吐出调用，而且拒绝 `parallel_tool_calls=false` ([vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html))。Qwen3-Coder 的 parser 按 schema 类型转换 `<parameter=…>` 的值，转换失败时退回字符串，于是类型错误的参数会以字符串形式泄漏出来 ([vLLM qwen3coder parser](https://docs.vllm.ai/en/v0.23.0/api/vllm/tool_parsers/qwen3coder_tool_parser/))。

结构化输出方面，vLLM 在 v0.12.0 移除了 `guided_json` 等 `guided_*` 参数，改用 `structured_outputs` ([vLLM structured outputs](https://docs.vllm.ai/en/latest/features/structured_outputs.html))。xgrammar 后端会预先拒绝一批 schema：带 `multipleOf` 的、带 `uniqueItems` 或 `contains` 的、多分支 `allOf` 的，等等 ([vLLM xgrammar backend](https://docs.vllm.ai/en/stable/api/vllm/v1/structured_output/backend_xgrammar/))。所以，如果一个服务还接受 `guided_json`，就可以推断它的 vLLM 版本低于 0.12。

### SGLang

SGLang 的 `required` 和具名调用用 EBNF grammar 实现，在默认的 xgrammar 后端上完整可用。它的 parser 名称和 vLLM 不一样：vLLM 叫 `deepseek_v3`、`hermes`、`openai`、`glm45`，SGLang 对应叫 `deepseekv3`、`qwen`、`gpt-oss`、`glm`。

SGLang 文档坦白了几种流式边界问题：`finish_reason="length"` 时，最后一个调用可能不完整，哪怕它的 JSON 能解析；`finish_reason="tool_calls"` 时，多数 parser 不检查每个调用是否闭合；自定义的 `stop` 序列如果恰好出现在参数里，会截出一段合法但被截断的 JSON ([SGLang tool parser](https://docs.sglang.io/advanced_features/tool_parser.html))。

### llama.cpp

llama.cpp 默认启用 `--jinja`，工具调用依赖模板。**`parallel_tool_calls` 默认关闭**，必须显式传 `true`，这与 OpenAI 的默认值相反。文档里的示例响应写的是 `finish_reason:"tool"`，这可能只是文档笔误，需要实测确认 ([llama.cpp function-calling.md](https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md))。

它的 json-schema-to-grammar 有几处与 OpenAI 相反或更弱的行为："不支持的特性被静默跳过"；`additionalProperties` 默认为 false；数值边界只对 `integer` 生效；`pattern` 必须以 `^` 开头、以 `$` 结尾 ([llama.cpp grammars README](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/grammars/README.md))。如果用了 `--skip-chat-parsing`，工具调用会以原始文本形式出现在 `content` 里 ([llama.cpp server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md))。

### Ollama

Ollama 原生的 `/api/chat` 中，`arguments` 是**对象**，没有 `id`，工具结果按 `tool_name` 匹配 ([Ollama tool calling](https://docs.ollama.com/capabilities/tool-calling))。它的 OpenAI 兼容端点**明确列出不支持 `tool_choice`**。`/v1/responses` 只做无状态处理，不支持 `previous_response_id` ([Ollama OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility))。

### TGI 与其他框架

TGI 的具名 `tool_choice` 接受一个非标准的裸字符串。它旧版文档里的响应形态与 OpenAI 差得很远：`tool_calls` 是对象而不是数组，`id: 0`，参数字段叫 `function.parameters`，`finish_reason` 是 `"eos_token"` ([TGI guidance](https://huggingface.co/docs/text-generation-inference/basic_tutorials/using_guidance))。这些形态在新版本是否已修正，本次没有核实。TensorRT-LLM 的约束解码后端可选 xgrammar 或 llguidance，但 structural tag 只有 xgrammar 支持 ([TensorRT-LLM guided decoding](https://nvidia.github.io/TensorRT-LLM/latest/features/guided-decoding.html))。

### 模型格式

模型自身的工具调用格式决定了 parser 的失败模式。主要有以下几类：

- **gpt-oss Harmony**：在 `commentary` 通道里用 `to=functions.x <|constrain|>json` 发起调用。工具调用之间的 CoT 必须回传，遇到 `final` 之后则丢弃 ([OpenAI Harmony cookbook](https://developers.openai.com/cookbook/articles/openai-harmony))。
- **DeepSeek V3.1**：用 `<｜tool▁calls▁begin｜>` 一类特殊 token 包裹调用，并且只在非思考模式下支持工具调用 ([DeepSeek-V3.1](https://huggingface.co/deepseek-ai/DeepSeek-V3.1))。
- **Kimi K2**：调用 id 格式为 `functions.{name}:{idx}`。官方直言，工具调用结束时的 finish_reason"在不同引擎上可能不同" ([Kimi K2 tool_call_guidance](https://huggingface.co/moonshotai/Kimi-K2-Instruct/blob/main/docs/tool_call_guidance.md))。

由此可以归纳出开源后端常见的失败类型：

1. 原始标记混在 `content` 里：parser 没开、开错了，或者调用写在了 `<think>` 内部。
2. 参数类型被字符串化：XML 风格的格式，或 Llama 把数组写成字符串。
3. 截断的 JSON 却配着 `finish_reason:"tool_calls"`。
4. `required` 不生效。
5. 非标准的 `finish_reason`：`eos_token`、`tool`、`stop`。

BFCL V4 把"格式敏感性"单列为一项评测，说明同一份权重换一套 parser 或模板，工具调用质量就会不同 ([BFCL V4 prompt variation](https://gorilla.cs.berkeley.edu/blogs/17_bfcl_v4_prompt_variation.html))。所以，网关背后接开源模型时，检测器测到的是"权重加框架配置"的组合。

## 网关把同一语义改写成可观测的指纹

主流网关现在都是多入站、多上游的矩阵。

- **new-api**：入站同时暴露 `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 和 Gemini 的 `generateContent`，由 RelayKit 负责四种协议之间的双向转换。它的 README 自己承认 "protocol-specific tools and fields may not map exactly" ([new-api](https://github.com/QuantumNous/new-api))。
- **CLIProxyAPI**：入站覆盖 OpenAI（含 Responses 和 WebSocket）、Gemini（含 Interactions）、Claude 和 Codex。上游包括各家 OAuth 订阅，也可以手工配置 OpenAI 兼容上游 ([CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI))。
- **sub2api**：用户所说的 "subapi" 最可能是指它，约 46.7k stars。它以同协议透传和账号池调度为主，并用 session_id 把会话粘在同一个上游账号上。文档写明的跨协议转换只有一条：Grok 分组把 `/v1/messages` 转到 xAI Responses ([sub2api](https://github.com/Wei-Shaw/sub2api))。因此它的兼容风险更可能出在请求头改写和账号切换上，而不是字段映射。
- **OpenRouter**：对工具定义分三档处理。上游实现了 OpenAI 接口就原样透传；上游是自定义接口就做属性映射；两者都不行时，把工具"转成 YAML 模板"注入 prompt ([OpenRouter API overview](https://openrouter.ai/docs/api/reference/overview))。

### 映射对照

| 行为 | OpenRouter | LiteLLM | CLIProxyAPI | new-api | sub2api |
|---|---|---|---|---|---|
| 不支持原生工具的模型 | 转成 YAML 提示词模板 | 未核实 | 未核实 | 未核实 | 透传为主 |
| `tool_choice:"required"` → Claude | 未说明 | 未说明 | `{"type":"any"}` | 未读到源码 | 透传 |
| `parallel_tool_calls:false` → Claude | 未说明 | 在支持列表中，但未说明映射 | 映射为 `disable_parallel_tool_use:true` | 未读到 | 透传 |
| `parallel_tool_calls:false` → Gemini | 未说明 | 未说明 | **映射为 mode `NONE`（禁用全部工具）** | 未读到 | — |
| `strict` | 未说明 | 未说明 | Claude 上透传；Gemini 上删除函数级 strict，改用 `VALIDATED` | 未读到 | 透传 |
| 非法 `arguments` 回放 | 未说明 | 解析失败会破坏会话（二手报告） | **静默替换为 `{}`** | 未读到 | 透传 |
| tool id | 未说明 | 拼接 `call_…__thought__<sig>` | 消毒后使用，或重新生成 | Gemini→Claude 路径曾每帧生成新 UUID（PR #5041 修复） | 透传 |
| 缺失 Gemini 签名 | `reasoning_details` 承载（有失败报告） | 注入占位签名 | 注入 `skip_thought_signature_validator` | 未读到 | — |
| 默认 `max_tokens`（Claude） | 未说明 | 4096 | 32000（模型名含 fable 时为 64000） | 未读到 | — |
| 额外字段 | `native_finish_reason`、`provider`、`usage.cost` | `provider_specific_fields`、`thinking_blocks` | `reasoning_content` | `reasoning_content`（推断） | — |
| 错误信封 | `code` 为**数字**，带 `metadata` | 未核实 | 未核实 | 未核实 | 未核实 |

来源：[CLIProxyAPI claude_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/claude/openai/chat-completions/claude_openai_request.go)、[CLIProxyAPI gemini_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/gemini/openai/chat-completions/gemini_openai_request.go)、[LiteLLM Gemini docs](https://docs.litellm.ai/docs/providers/gemini)、[LiteLLM Anthropic docs](https://docs.litellm.ai/docs/providers/anthropic)、[OpenRouter API overview](https://openrouter.ai/docs/api/reference/overview)、[new-api PR #5041 mirror, secondary](https://gh.r-mj.com/QuantumNous/new-api/pull/5041)、[sub2api](https://github.com/Wei-Shaw/sub2api)。

CLIProxyAPI 还有几处细节值得记录：同一 `tool_call_id` 的重复结果会被去重；`cache_control` 会从 `tool_result` 内部上提到块级；请求里有 system 但没有 messages 时，它会插入一条空文本的占位 user 消息 ([CLIProxyAPI claude_openai_request.go](https://raw.githubusercontent.com/router-for-me/CLIProxyAPI/main/internal/translator/claude/openai/chat-completions/claude_openai_request.go))。这些都是"冗余逻辑"：它们改变了 prompt 前缀和缓存命中，而客户端看不到。

### 流式、usage 与错误归一化

流式工具调用是网关 bug 最集中的地方：

- **new-api** 的 Gemini 流：在第一个带工具调用的 chunk 前，先发一个 `arguments` 被清空的起始帧 ([new-api relay-gemini.go](https://raw.githubusercontent.com/QuantumNous/new-api/main/relay/channel/gemini/relay-gemini.go))。
- **LiteLLM**：一个 OpenAI delta 里含多个 tool call 时，转换到 Anthropic 会丢调用 ([LiteLLM PR #26636 summary](https://codspeed.io/BerriAI/litellm/branches/freddyhaddad%3Afix%2Fanthropic-stream-multi-tool-call))。
- **Bifrost**：把 vLLM 的混合流转成 Anthropic 格式时，把 `stop_reason` 发成了 `end_turn`，本应是 `tool_use` ([bifrost #3638](https://github.com/maximhq/bifrost/issues/3638))。

usage 的口径更乱。new-api 的源码注释说明 Claude 的 `input_tokens` 不含缓存读写，转成 OpenAI usage 时要重新计算。上游 usage 不完整时，new-api 用估算值，并给每个 `tool_use` 加 40 个 completion token ([new-api relay-claude.go](https://raw.githubusercontent.com/QuantumNous/new-api/main/relay/channel/claude/relay-claude.go))。这种"整数加固定步长"的模式可以作为识别估算 usage 的特征。OpenRouter 则把 finish_reason 归一化，原始值放进 `native_finish_reason`，并保证 usage 在 `[DONE]` 之前恰好出现一次 ([OpenRouter API overview](https://openrouter.ai/docs/api/reference/overview))。

错误归一化让同一端点可能返回两种信封。Vercel AI Gateway 的 `/v1/messages` 明确分两类处理：认证、计费、路由类错误用网关自家格式，没有顶层 `type`；请求校验错误用 Anthropic 格式 ([Vercel anthropic-compat](https://vercel.com/docs/ai-gateway/sdks-and-apis/anthropic-compat))。检测器因此要分别构造三类错误（坏 key、校验失败、上游失败），逐一比较信封。

### 现有测试工具都不做跨协议差分

现有工具大致分三类。

一类是规范一致性测试。llm-comply v0.5.0 覆盖五种格式，但每种只有 8 到 13 个测试，而且只对真实端点发请求 ([llm-comply PyPI](https://pypi.org/project/llm-comply/))。Open Responses 的验收测试按 OpenAPI schema 校验，大约 10 个浏览器测试加 7 个 WebSocket 测试，不涉及结构化输出 ([Open Responses compliance](https://www.openresponses.org/compliance))。Am I OpenAI Compatible 测的是推理服务器，不测网关 ([Am I OpenAI Compatible matrix](https://heiervang-technologies.github.io/am-i-openai-compatible/compatibility-matrix/))。

一类是面向网关的探针。CompatCanary 只覆盖 OpenAI 侧协议 ([CompatCanary](https://docs.litellm.ai/docs/projects/CompatCanary))。

一类是安全审计。api-relay-audit 检查 token 注入、tool-call 改写、SSE 异常，以及 thinking signature 等安全信号，但不做兼容性矩阵 ([api-relay-audit README](https://raw.githubusercontent.com/toby-bridges/api-relay-audit/00ce80208ea1178ac39116bf0843517a748e4dce/README.md))。

另外，gpt-oss 的 compatibility-test 给出了可以复用的指标：invalid request 数应为 0，pass@k 与 pass^k 都应超过 90% ([gpt-oss verifying implementations](https://developers.openai.com/cookbook/articles/gpt-oss/verifying-implementations))。

这些工具都没有做以下几件事：同一语义请求经网关发送与直连原厂发送之间的字段级差分；四个入站协议对同一上游的交叉比较；签名和 id 的往返测试；结构化输出到底是真约束还是只靠提示词的鉴别。

## 检测器架构：以差分为核心，实测与 mock 双模式互补

### 分层架构

检测器分为七层，数据单向流动。

1. **探针定义层**：用声明式 YAML 或 JSON 描述每个探针，包括语义请求、适用的入站协议、预言机（oracle）类型和成本。
2. **协议适配层**：把同一语义请求渲染成 OpenAI Chat、Responses、Anthropic Messages 和 Gemini generateContent 四种 wire 请求。可选的第五种是 Gemini Interactions。
3. **执行层**：发出 HTTP/SSE/WebSocket 请求，保存原始字节、每个分块的时间戳和响应头。
4. **规范化层**：把响应解析为中间表示，并提取它的"形状签名"。
5. **差分与分类层**：与基线比较，按偏差分类法打标签。
6. **指纹层**：把偏差向量映射到"网关家族"和"真实上游"的假设上。
7. **报告层**。

关键的设计决定是：**不把"与原生协议完全一致"当作唯一标准**。判断依据分成三档预言机：

- **静态不变量**：来自 `openapi.yaml`、SDK 类型和文档里的错误串。
- **直连基线**：同一请求直接发给原厂，实测得到的形状分布。
- **官方转换基线**：用原厂自家的兼容层作为"跨协议转换的官方参考"，包括 Anthropic 的 `/v1/` OpenAI 兼容层、Gemini 的 `/v1beta/openai/`，以及 Vertex 的 OpenAI 端点。

第三档很重要。比如网关在 OpenAI 入站上忽略 `strict`，这与 Anthropic 官方兼容层的行为一致 ([Claude OpenAI SDK compatibility](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk))，应标为"与官方转换一致"，而不是偏差。

### 探针体系

探针按九组组织。每个探针只隔离一个变量，并声明它的预言机类型：形状断言、基线差分、应失败（期望 400）、统计违规率或时序。下表是首批高信号探针。表中的期望值都来自前文已引用的官方规则，未经实测的部分已注明。

| 组 | 探针 | 入站 | 官方基线期望 | 揭示的偏差 |
|---|---|---|---|---|
| A 形状 | 单工具非流式调用 | 全部 | 各协议字段集、id 形状、参数类型、结束信号 | id 前缀被改、有调用时 `content` 是 `""` 还是 `null`、多出字段 |
| A 形状 | 并行双调用 | 全部 | OpenAI `index` 连续；Anthropic 多个 `tool_use`；Gemini 多个 part，签名只在第一个 | 丢调用、签名位置错 |
| A 形状 | 零参数工具，强制调用 | Chat/Messages | 以基线为准（文档未规定是 `""` 还是 `"{}"`） | 空参数的表示方式 |
| B 控制 | `tool_choice:"required"` 发往 Opus 5.5 | Chat | 官方兼容层返回 400 | 返回 200，说明丢弃了 tool_choice 或换了模型 |
| B 控制 | `tool_choice:{type:"any"}` 发往 Opus 5.5 | Messages | 400，固定错误串 | 透传与否、错误串是否被改写 |
| B 控制 | `parallel_tool_calls:false`，Gemini 上游 | Chat | 仍可调用，至多一次（需网关自行截断） | CLIProxyAPI 映射为 `NONE`，不再调用 |
| B 控制 | `tool_choice:"none"` 带 tools | Chat | 不调用 | vLLM 后端在 content 里漏出原始 `<tool_call>` |
| B 控制 | GPT-6 Astra 的 Chat 工具调用 | Chat | 官方不支持 | 返回 200，说明后台做了转换 |
| C 往返 | 文本放在 `tool_result` 之前 / 缺一个结果 | Messages | 400 "immediately after" | 网关重排后放行 |
| C 往返 | 同一 id 的重复结果 | Chat | 以基线为准 | 被去重 |
| C 往返 | 篡改 Anthropic thinking `signature` | Messages | 400 "cannot be modified" | 被剥离后返回 200 |
| C 往返 | 删除 Gemini 3+ 签名 / 交错排列并行结果 | Chat/Gemini | 400 "missing a `thought_signature`" | 注入占位值后返回 200 |
| C 往返 | `store:false` 回放 reasoning item | Responses | 接受 `encrypted_content` | 剥离或拒绝 |
| D 流式 | 工具流状态机 | 全部 | 各协议事件语法（见第一部分） | id/name 中途变化、参数多出 `{}`、finish 重复、usage 帧数不对 |
| D 流式 | 累计 usage | Messages | `message_delta` 中为累计值 | 被加总后重复计数 |
| D 流式 | `eager_input_streaming` | Messages | 首个片段更早、更长 | 字段被剥离后表现为缓冲式突发 |
| E Schema | 根 `anyOf` / 缺 `additionalProperties:false` | Chat | 400 `invalid_json_schema` | 静默放行 |
| E Schema | `minimum` / `oneOf` / 递归，直发原始请求 | Messages | 400 | 剥离或降级为提示词 |
| E Schema | `maxLength:3` 加诱导长串 | 全部 | Gemini 剥离该关键字，Anthropic 400，OpenAI 待实测 | 统计违规率，区分是真约束还是提示词约束 |
| E Schema | 21 个 strict 工具 / 25 个可选参数 / 17 个联合类型参数 | Messages | 400 | strict 被丢弃 |
| E Schema | 只有大小写差别的 enum；可选属性写在 required 前面 | 全部 | Claude 大小写可能漂移；Claude 先输出 required | 识别真实上游 |
| F 错误 | 坏 key / 校验失败 / 上游失败 | 全部 | 各厂商信封与状态码 | 信封归一化、`code` 类型、400 被包成 500/502 |
| G 计费 | `count_tokens` 加工具前后的差值 | Messages | 与官方开销表一致 | 换了模型、注入了隐藏提示 |
| G 计费 | usage 算术一致性 | 全部 | 缓存口径自洽 | 估算出的 usage（每个工具 +40） |
| H 版本/头 | `anthropic-version:2026-10-21` 加 `temperature` | Messages | 400；换成 `2023-06-01` 则接受 | 版本头被忽略或改写 |
| H 版本/头 | `Authorization: Bearer` 与 `x-api-key` | Messages | 两种都接受 | 只认其中一种 |

版本和鉴权头这两项的依据是 Anthropic 的迁移说明：在 `2026-10-21` 下，`temperature`、`top_p`、`top_k` 即使取默认值也会返回 400；新版 SDK 改用 Bearer 发送 key，API 两种 header 都接受 ([Claude Migrating to 2026-10-21](https://platform.claude.com/docs/en/api/migration-2026-10-21))。

### 基线采集

基线的主键是 `(厂商, 平台, 协议, 端点, 模型, API 版本头, 日期)`，因为同一个模型在 Bedrock、Vertex 和一方 API 上的能力并不相同。例如 Bedrock 不支持服务端工具里的 web search 和 code execution ([Claude in Amazon Bedrock](https://platform.claude.com/docs/en/build-with-claude/claude-in-amazon-bedrock))。

每个探针对直连原厂重复 N 次（建议 N≥5）。基线保存的不是具体的值，而是**形状分布**：每个 JSON 路径的出现率、类型、枚举值集合、字符串类别（从样本里学到的前缀、字符集和长度区间，比如 Anthropic 的 `toolu_` 前缀），以及流式事件序列归约成的"事件语法串"。

静态不变量要从机器可读的来源生成，并带上版本戳。可用的来源有：`openai/openai-openapi` 中自动同步的 `openapi.yaml` ([openai-openapi](https://github.com/openai/openai-openapi))、各 SDK 的类型定义，以及文档中的固定错误串。

基线漂移是常态，所以要定期重采，并做"基线对基线"的比较。只有那些在网关上出现、而直连新基线里没有的差异，才算作网关偏差。已知的漂移点包括：Gemini 2.5 自 2026-12-01 起自动路由到 3.x，并改变签名校验 ([Gemini Changelog](https://aistudio.google.com/docs/changelog.md))；Anthropic 的强制 `tool_choice` 在 2026 年 9 月之后陆续被禁用 ([Claude Release notes](https://platform.claude.com/docs/en/release-notes/overview))。

对开源模型，可以自建一个参考 vLLM 部署作为基线，固定 parser、模板和版本，再配合 gpt-oss 的 compatibility-test 做交叉验证。

### 实测模式与 mock 上游模式

**实测模式**：网关连接真实上游，检测器拿它和直连原厂的结果比较。只有真实上游才能执行的校验，必须在这个模式下验证：签名有效性、strict schema 的 400、强制调用的拒绝、grammar 是否真的约束了输出、`count_tokens` 的开销。它的代价是 token 成本、非确定性和速率限制。行为类探针要跑 k 次，按 gpt-oss 的方法报告 pass@k 与 pass^k，以及违规率的置信区间。

**mock 上游模式**：检测器自己起一个假上游，能说 OpenAI、Anthropic 和 Gemini 的协议，把它注册为网关的一个渠道。这种做法适用于允许自定义上游 base URL 的自托管网关。CLIProxyAPI 已支持手工配置 OpenAI 兼容上游 ([CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI))；new-api、LiteLLM 的 Anthropic 或 Gemini 型渠道能否指向自定义地址，需要逐一核实。OpenRouter 这类 SaaS 网关无法挂 mock。

mock 模式有四个独特价值：

1. **看见请求改写。** mock 收到的就是"上游视角"的请求，能直接看出网关注入的 system 块、默认 `max_tokens`、被删掉的 `strict`、消毒后的函数名、被重写的 schema 关键字，以及被增删的 `anthropic-beta`、`anthropic-version` 和鉴权头。同协议透传时，期望投影就是原请求本身，任何差异都是改写。跨协议时，期望投影由官方转换基线的映射规则给出。
2. **剧本化响应，确定性地测转换。** mock 可以按剧本返回各种边界响应，而且不花 token：并行调用、非法 JSON 参数、不带 `id` 的 Gemini `functionCall`、只在首个 part 带签名、`partialArgs` 分片、`MALFORMED_FUNCTION_CALL`、`pause_turn`、`refusal`、`model_context_window_exceeded`、流中间出错、带缓存明细的 usage。这样就能确定性地检验网关如何转换响应。
3. **验证签名往返。** mock 下发随机的 `signature`、`thoughtSignature` 和 `encrypted_content`，在下一轮逐字节校验网关的回传。这样可以直接抓到占位签名注入。
4. **当严格的协议校验器。** mock 本身就按官方规则校验收到的请求，比如 `tool_result` 是否排在最前、`disable_parallel_tool_use` 是否放在 `tool_choice` 内部，把网关在真实上游那里会触发的违规提前报告出来。

mock 模式有局限：它不能模拟模型行为，也不能伪造上游私有的校验逻辑。网关常按模型名走不同分支（例如 CLIProxyAPI 模型名含 fable 时 `max_tokens` 取 64000），所以 mock 应该接受任意模型名，以触发这些分支。

两种模式可以结合成"录制后回放"：在实测模式下录下真实上游的响应，再通过 mock 回放，就得到可以放进回归测试的确定性用例。

### 指纹与差异矩阵

规范化层做以下几件事：

- **易变值替换为形状。** id、时间戳和文本替换为形状签名，不比较具体值。
- **参数按语义比较。** `arguments`/`input`/`args` 一律解析成对象后比较。键顺序作为单独的特征记录，因为它能区分 Anthropic 的 required-first 和 Vertex 的字母序。
- **流式归约为事件语法串。** 每个协议用一个状态机把 SSE 归约，例如 Anthropic 的 `ms (cbs cbd* cbst)+ md+ mstop`，再与基线语法比较。
- **记录时序特征。** 包括首 token 时间（TTFT）、分块间隔分布，以及首次使用某 schema 时的编译延迟。后者只作弱信号。

差异分类法如下：

| 标签 | 含义 |
|---|---|
| `MISSING` / `EXTRA` | 字段缺失或多出 |
| `TYPE_CHANGED` | 类型变了，例如字符串与对象互换，`code` 从字符串变成数字 |
| `ENUM_REMAPPED` | 枚举值被重新映射 |
| `ORDER_CHANGED` | 顺序变了 |
| `ID_SHAPE` | id 形状不符 |
| `ACCEPT_FLIP` | 应被拒绝的请求被接受了。这是最高优先级的标签 |
| `REJECT_FLIP` | 应被接受的请求被拒绝了 |
| `SEMANTIC_DEGRADED` | 约束执行变弱，例如违规率显著上升 |
| `STREAM_GRAMMAR` | 流式事件序列违反协议语法 |
| `USAGE_ARITH` | usage 算术不自洽 |
| `INCONCLUSIVE` | 证据不足以下结论 |

差异矩阵的行是探针，列是 `(网关 × 入站协议 × 上游)`，单元格放标签和证据指针。

从矩阵可以提取指纹向量，用来推断网关家族和真实上游。几个例子：`native_finish_reason` 加上数字型错误 `code` 指向 OpenRouter；`provider_specific_fields` 或 id 中带 `__thought__` 指向 LiteLLM；缺签名时放行，加上默认 `max_tokens` 为 32000，指向 CLIProxyAPI。真实上游则可以从 Anthropic 的固定错误串、`toolu_` 和 `srvtoolu_` 前缀、`count_tokens` 的开销差值，以及 Gemini 的大写 `status` 来推断。

### 报告输出

报告同时输出机器可读的 JSON 和人可读的 Markdown/HTML。每条发现包含以下内容：探针 id；入站、上游和模型；基线版本戳（日期、文档或规范版本）；偏差标签；严重级；置信度；可复现的 curl；请求与响应的最小差异片段。

严重级按对客户端的影响划分：

| 级别 | 含义 | 例子 |
|---|---|---|
| S1 | 中断 agent 循环 | 第二轮 400、丢失工具调用、`required` 变成禁用 |
| S2 | 静默降级 | 占位签名、schema 退化为提示词、非法参数被改成 `{}` |
| S3 | 主流 SDK 能容忍的形状偏差 | 多出字段、`content` 是 `""` 而不是 `null` |
| S4 | 外观差异 | 不影响使用的细节 |

再提供按客户端画像加权的兼容分。例如，以 Anthropic Messages 加 thinking 回放为主的画像，与以 Responses 加 reasoning item 为主的画像，关注的探针权重不同，可以分别对应 Claude Code 和 Codex 这类客户端。报告还应输出整张差异矩阵的热力图，以及"与官方转换一致"和"与原生一致"两列对照，避免把原厂兼容层本身的取舍误判成网关的问题。

### MVP 范围

| 维度 | MVP 包含 | 后续迭代 |
|---|---|---|
| 入站协议 | OpenAI Chat、Anthropic Messages、Responses（HTTP，非 WebSocket） | Responses WebSocket、Gemini 原生 generateContent 与 Interactions、Realtime |
| 上游 | OpenAI、Anthropic、Gemini 一方 API | Bedrock、Vertex、自建 vLLM/SGLang 参考部署 |
| 探针 | A–H 组约 30 个高信号探针，以上表为起点 | 关键字全量矩阵（约 60 个）、JSONSchemaBench 语料抽样、内置工具与多模态 `tool_result` |
| 模式 | 实测模式；mock 上游模式支持 OpenAI Chat 与 Anthropic Messages 的剧本化响应，以及签名回显校验 | Gemini mock（`partialArgs`、签名）、录制后回放 |
| 流式校验 | Chat 与 Messages 状态机 | Responses 的 59 种事件、Gemini 分块 |
| 统计 | 行为探针 k=5，报告 pass^k | 自适应采样与置信区间 |
| 输出 | JSON 加 Markdown、差异矩阵、S1–S4 | HTML 热力图、CI 门禁、客户端画像加权 |

MVP 的验收标准是：对 CLIProxyAPI、LiteLLM 和 new-api 的自托管实例，能复现本报告中有源码依据的偏差；对直连原厂，自比不出现假阳性。前者包括 `parallel_tool_calls:false` 被映射为 `NONE`、非法参数被改成 `{}`、占位签名、额外 system 注入和默认 `max_tokens`。

### 风险与不确定性

**基线的不确定性。** 本报告依据的文档是经摘要抓取的。不少期望值尚未实测，例如：Anthropic 对缺少 `additionalProperties:false` 的 schema 是自动补上还是返回 400；OpenAI 对 `const`、`oneOf` 和长度约束的态度；Chat 流式工具调用的精确帧序列；Gemini 的 `response` 不是对象时是否报 400。这些都要在采集基线时先确认，再固化为断言。模型和协议漂移快，基线必须带日期，并定期重采。

**黑盒的不可判定性。** 黑盒测试无法区分"网关改写了请求"和"上游模型或路由变了"。模型替换只能作为概率性信号，api-relay-audit 也明确说明，身份信号不能单独证明模型被替换 ([api-relay-audit README](https://raw.githubusercontent.com/toby-bridges/api-relay-audit/00ce80208ea1178ac39116bf0843517a748e4dce/README.md))。

**探针被识别。** 网关可能识别出探针流量并做特殊处理。探针应与正常流量混合，做参数随机化，并避免固定的提示词指纹。

**成本、配额与合规。** 应失败探针几乎不花 token，统计类探针则很贵。对 sub2api 这类把订阅额度转成 API 的中转站做高频探测，可能触发上游账号风控，或违反订阅条款。检测器应提供速率预算和"只做零成本探针"的模式，并让使用者自行确认测试授权。

**mock 模式的覆盖缺口。** mock 不能验证只有真实上游才执行的语义，比如签名的密码学有效性和 grammar 的实际约束力，所以 mock 结果只能证明"转换是否保真"，不能证明"上游是否会接受"。

**密钥安全。** 检测器同时持有多个网关和原厂的密钥，报告中的请求证据必须脱敏。

## 结论

这项调研最值得带走的一点是：兼容性的主要风险不在"能不能跑通"，而在"应该失败的请求是否仍然失败"。签名校验、strict schema 的 400、强制调用的拒绝，都是原厂刻意设置的护栏。网关为了提高成功率而绕过这些护栏，比如注入占位签名、把 schema 降级为提示词、把非法参数改成 `{}`，会把可以定位的错误变成不可见的质量下降。所以检测器的核心资产是一套**负空间探针**：每个探针都对应一条原厂明确拒绝的规则，检查经网关之后这条规则是否还在。

第二个启示是，"官方基线"本身要分两层。原厂自家的 OpenAI 兼容层同样会做有损取舍：Anthropic 忽略 `strict` 且只接受 strict 的 `json_schema`，Gemini 静默忽略不支持的参数。跨协议网关的正确参照应当是"官方转换语义"，而不是"原生协议"。在此基础上，mock 上游模式能把网关测试从昂贵、随机的实测，变成廉价、确定、可回归的转换验证。它最适合率先落地的场景，是大量 agent 用户所依赖的自托管中转（new-api、CLIProxyAPI、LiteLLM）。2026 年强制 `tool_choice` 被禁用、API 版本切换、Gemini 自动路由等变化表明，一份不带日期的兼容性结论很快就会过期，检测器必须把时间作为基线的一个维度。
