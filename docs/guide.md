> 这是详细使用指南（探针格式、判定逻辑、可插拔架构）。项目概览见仓库根目录的 [README](../README.md)。文中个别数字（探针总数等）以 `gwprobe list` / `gwprobe coverage` 的实际输出为准。

# gwprobe

LLM API 网关的黑盒兼容性检测器。

做法是把同一语义的请求分别经网关和直连原厂（或 mock 上游）各发一次，逐字段比较两边的工具调用、json_schema、流式事件、错误信封和 usage。目标是找出网关对请求和响应做了哪些隐性改写，尤其是"本该失败却成功了"这一类。

设计依据是调研报告《LLM工具调用与JSON Schema兼容调研》第六章。本仓库是它的 MVP 骨架。

## 快速开始

需要 Node ≥ 23.6，因为要直接运行 TypeScript。运行时只依赖 `yaml` 一个包。

```bash
npm install
npm test                 # 单元测试 + 端到端（自检零发现，14 种坏网关改写全部检出）
npm run selfcheck        # 起临时 mock，所有探针自比，生成 out/selfcheck-*/report.md
node src/cli.ts list     # 列出探针
```

### Web 控制台（推荐）

```bash
npm run ui               # http://127.0.0.1:7788 ，只监听本机
```

控制台有四个页面：

- **运行**：
  - 依次选择测试、配置目标、确认范围。可选择网关兼容性、真实 CLI 测试或本机 mock 自检。
  - **通用兼容性（推荐）** 检查工具调用、多轮、Schema、流式、搜索、用量和错误等常见行为。**字段与枚举接受度** 运行自动生成的输入探针，字段实际生效需要对应的行为断言。**全部已收录探针** 可纳入高成本的规模边界等测试。所选目标和协议决定实际执行项。
  - 使用已保存目标时，可勾选的协议由所选目标中已启用且填了 Model ID 的协议决定。多个目标配置不同，确认页会列出各目标的跳过项。
  - 确认页按目标和协议列出执行项、基线执行、跳过项和探针判定。固定探测请求和会随响应变化的执行项分别统计。CLI 测试显示任务与产物通过条件。
  - 「确认并开始」提交页面已确认的范围。运行页显示进度并提供取消。
- **结果**：
  - 按目标和协议显示生成接入、用例判定和 HTTP 状态。符合预期的比例及 95% Wilson 区间以通过、按预期拒绝和证实差异为分母。样例问题、可选能力、接入问题、待核实和跳过分别列出。
  - 正文保留 HTTP 状态分布、成功生成的总耗时和首字节耗时、核心场景矩阵与 S1–S4 证据分布。点图形、数值或结构规则可进入对应筛选的用例列表。结构表分别显示官方路径和实测地址。
  - 用例列表支持按探针 ID、名称或功能搜索，按目标、协议、HTTP 状态和判定筛选。开启「隐藏纯 HTTP 200」可集中查看其他状态，保留没有 HTTP 状态的用例。分页时保持筛选。关闭证据可继续原来的列表。
  - 每个用例给出测试目的、适用条件、预期与实测、原因、影响和排查步骤。桌面可从对应主样例或孪生轮次展开本机保存的往返。额外采样和边界试验按各自留存的摘要展示。
  - `customer.html` 可离线打开并展开用例。把 `customer.md` 与同名 `customer.html` 一起保存，Markdown 中的链接会在网页中打开相应证据。技术报告保留审计账本和边界记录。原始报文保存在本机 `results.json`，历史报告可用当前规则离线复核。
- **历史**：列出 `out/` 下的历史结果；任一结果可以「存为基线」，之后在运行页选它做逐字段差分，不必再花一次请求。
- **目标**：新增或编辑目标，内置 DeepSeek、OpenRouter、OpenAI、Anthropic、Gemini 兼容层、new-api、CLIProxyAPI、LiteLLM 的预设。在这里粘贴的 key 只写入本机 `.env`，`targets.yaml` 里只记变量名，页面不会回显 key。

### 实测模式：网关 vs 原厂

```bash
cp targets.example.yaml targets.yaml   # 填模型名
cp .env.example .env                   # 填 key；npm run gwprobe / ui 会自动读取 .env
npm run gwprobe -- run --target openrouter --baseline anthropic --protocol openai_chat --max-cost low
```

每次都实时请求基线会重复花钱，可以先存成快照，之后复用：

```bash
node src/cli.ts baseline --target anthropic --out baselines/anthropic-2026-11-26
node src/cli.ts run --target newapi --baseline-dir baselines/anthropic-2026-11-26
```

### mock 上游模式：零 token、确定性

```bash
npm run mock -- --verbose        # 监听 127.0.0.1:8787，三种协议都支持
```

把被测网关的某个渠道的 base URL 指向 `http://127.0.0.1:8787`，OpenAI 兼容渠道和 Anthropic 渠道都可以，模型名随意填（例如 `mock-model`）。然后运行：

```bash
node src/cli.ts run --target newapi-via-mock --baseline mock-direct
```

mock 会把网关发来的每一个上游请求记进日志，检测器事后按 run id 拉取。由此可以看到网关改写后的上游请求，包括注入的 system、默认的 `max_tokens`、被删掉的 `strict`、被剥离的 schema 关键字，以及结构化输出被换成 tool-forcing 的情况。mock 还能确定性地制造各种边界响应，并逐字节校验网关回传的推理签名。

### CI 门禁

```bash
node src/cli.ts run --target newapi --baseline-dir baselines/x --fail-on S2   # 接入失败或出现 S1/S2 时退出码为 1
```

## 目录

```
src/
  types.ts              探针 / 目标 / IR / 发现 的类型
  config.ts             探针（YAML）与目标的加载
  protocols/            协议适配层：语义请求 → wire；响应/SSE → 规范化 IR；构造下一轮；请求摘要
    openai_chat.ts  anthropic_messages.ts  openai_responses.ts
  sse.ts                增量 SSE 解析
  executor.ts           发送请求，保留原始字节、响应头、事件时间戳；生成复现 curl
  runner.ts             单个（探针 × 目标 × 协议）：渲染 → 发送 → 第二轮回传 → 拉取 mock 日志
  oracle.ts             差分与分类：静态不变量 / 探针期望 / 直连基线 / mock 日志
  schema_rules.ts       各家 strict JSON Schema 子集规则
  fingerprint.ts        网关家族与真实上游的指纹规则
  report.ts             results.json + report.md（差异矩阵、按严重级分组的发现、运行观测、指纹）
  suite.ts              一次完整检测的编排（基线 → 目标 → 判定 → 指纹），CLI 与控制台共用
  ui/                   Web 控制台：server.ts（本机 API + SSE 进度）、index.html / app.js / app.css（无构建）
  mock/                 mock 上游：剧本、官方形状渲染、严格校验器、签名下发与校验
  cli.ts
probes/                 103 个探针（A–F 基础、R 推理、G Agent、T 内置工具、P 特殊逻辑、SM Schema 矩阵）+ _tools/ 工具集
test/                   单元测试；端到端测试；坏网关模拟器（helpers/naughty_gateway.ts）
```

## 探针格式

一个探针就是一个 YAML 文件。`request` 写协议无关的语义请求，适配器渲染为 Chat Completions、Responses、Messages 或 Gemini generateContent。

```yaml
id: B2-parallel-false
group: B 控制
title: parallel_tool_calls false 至多一次调用
protocols: [openai_chat, anthropic_messages, openai_responses]
oracle: [shape, baseline_diff]   # shape | baseline_diff | should_fail | stat | timing
cost: low                        # zero | low | high，配合 --max-cost
mock_script: parallel_tool_calls # mock 上游按哪个剧本回复（src/mock/scripts.ts）
request:
  max_tokens: 512
  messages: [{ role: user, content: "..." }]
  tools: [{ name: get_weather, parameters: { ... } }]
  parallel_tool_calls: false     # Anthropic 渲染为 tool_choice.disable_parallel_tool_use
extra:                           # 按协议合并到请求体，显式 null 会发送为 JSON null
  anthropic_messages: { thinking: { type: adaptive } }
omit: { openai_chat: [store] }    # 省略渲染结果里的指定顶层字段
followup:                        # 可选：第二轮回传工具结果
  tool_results: { get_weather: { condition: sunny } }
  mutate: tamper_signature       # 可选：tamper_signature | drop_signature
expect_first: { ok: true, tool_calls_min: 1 }
expect: { ok: true, tool_calls_max: 1 }
severity: S3                     # 可选，覆盖默认严重级
tolerate: [SEMANTIC_DEGRADED]    # 可选，静态检查中容忍的标签
```

`expect` 字段说明：

| 字段 | 含义 |
|---|---|
| `ok` | `true` 表示必须成功；`false` 表示必须被拒绝（应失败探针） |
| `status` | 允许的 HTTP 状态码列表 |
| `tool_calls_min` / `tool_calls_max` | 工具调用次数的下限 / 上限 |
| `allowed_tool_names` | 每个返回的客户端调用都须在白名单内。用 `tool_calls_min` 要求至少一次调用 |
| `candidates` | 原生响应应返回的候选数。多候选独立保留 `index`、工具调用与终态 |
| `finish` | 允许的结束信号，取值见下 |
| `json_text` | 文本必须能解析为 JSON |
| `schema_valid` / `schema_key_order` | 检查实际发送的 schema 及可选的键顺序。截断、拒答与内容屏蔽单独呈现 |
| `web_citations` | 检查引用区间、来源关联和服务端搜索错误。mock 日志记录可确定的正文与来源对应关系 |
| `stream_valid` | 必须是合法的流式响应 |
| `usage_chunk` | 流式末尾必须带 usage 块 |

`finish` 是跨协议归一化后的值：`stop`、`length`、`tool_call`、`refusal`、`content_filter`、`pause`、`other`。

## 判定逻辑

判定依据分三档：

1. **静态不变量**：协议本身的硬规则。
   - 参数的 wire 类型：OpenAI 是字符串，Anthropic 是对象。
   - 错误信封是否符合入站协议。
   - 流式事件语法，由三个状态机校验。
   - usage 的算术是否自洽。
   - tool id 的形状。
2. **直连基线**：同一探针直连原厂，比较两边的形状签名（JSON 路径 → 类型）、结束信号枚举、接受与拒绝的结果、id 形状、推理字段和事件语法串。
3. **mock 上游日志**：
   - 网关发出的上游请求是否违反官方规则，即真实上游会不会 400。
   - 请求改写，同协议逐字段比较，跨协议按语义摘要比较。
   - 响应改写：mock 吐出的工具调用和客户端最终收到的是否一致。
   - 推理签名是 ok、missing、mismatch 还是 forged。

偏差标签（`src/types.ts`）：

| 标签 | 含义 |
|---|---|
| `ACCEPT_FLIP` | 应被拒绝的请求被接受了（最高优先级） |
| `REJECT_FLIP` | 应被接受的请求被拒绝了 |
| `MISSING` / `EXTRA` | 字段缺失 / 多出 |
| `TYPE_CHANGED` | 类型变了 |
| `ENUM_REMAPPED` | 枚举值被重新映射 |
| `ID_SHAPE` | id 形状不符 |
| `SEMANTIC_DEGRADED` | 约束执行变弱 |
| `STREAM_GRAMMAR` | 流式事件序列违反协议语法 |
| `USAGE_ARITH` | usage 算术不自洽 |
| `REQUEST_REWRITE` | 请求被改写（mock 模式） |
| `RESPONSE_REWRITE` | 响应被改写（mock 模式） |
| `UPSTREAM_INVALID` | 网关发出了上游会拒绝的请求（mock 模式） |
| `SIGNATURE_FORGED` | 推理签名被替换或篡改（mock 模式） |
| `INCONCLUSIVE` | 证据不足以下结论 |

严重级：

| 级别 | 含义 |
|---|---|
| S1 | 这一用例的预期操作中断，如请求被拒或工具回合无法继续 |
| S2 | 业务行为或结果有实质差异，如流式用量计数重复 |
| S3 | 字段或类型有差异，影响依赖它的客户端 |
| S4 | 外观或弱参考差异，是否影响业务需另行验证 |

## 探针目录（共 207 个，按成本分档）

| 组 | 数量 | 内容 |
|---|---|---|
| A 形状 / B 控制 / C 往返 / D 流式 / E Schema / F 错误 | 17 | 第一版的协议形状冒烟：单工具往返、并行、tool_choice、签名往返与篡改、流式状态机、strict 拒绝、错误信封 |
| R 推理控制 | 16 | effort 是否真的生效（low/high 各采样 3 次比较推理量）、关闭思考、非法取值、7 个取值的接受矩阵、预算（budget_tokens / thinkingBudget）、流式里的推理增量、预算被推理吃光、推理+强制工具 |
| G 多轮 Agent | 10 | 三步研究循环、工具报错重试、并行结果乱序回传、工具调用后追问、对话中途增换工具、前缀缓存命中；Claude Code / Codex CLI / Cursor 三种客户端请求形状的回放 |
| T 内置工具与搜索 | 8 | 各家服务端 web search（含流式）、`pause_turn`、自定义语法工具（custom）、Anthropic 内置 bash、`previous_response_id` 链式续写与伪造 id、Gemini 内置+自定义混用 |
| P 特殊逻辑 | 24 | stop 序列、max_tokens 生效、`n`、developer 角色、连续同角色消息、10 种工具名边界、边界参数往返、被截断的工具调用、429/529/HTML 502/流中错误的透传、版本头、`count_tokens` |
| K Agent 接入 | 104 | 四个编码 Agent 的接入回放（见下）|
| SM Schema 矩阵 | 31 | 校验 schema 关键字及跨字段约束。区分 `rejected(状态码)`、`enforced`、`violated` 和拒答、截断等终态 |

协议覆盖：OpenAI Chat、Anthropic Messages、OpenAI Responses、Gemini generateContent（原生，含流式与 `thoughtSignature`）。


### Agent 请求回放（K 组）

依据 `reports/Agent 接入与网关兼容策略调研.md` 与 `research_notes/Agent 接入与网关兼容策略调研/`：对每个 Agent 复刻它真实发给网关的请求（头、body 字段、工具集、流式）、它的 thinking 控制逻辑，以及它依赖的兼容开关。

| Agent | 协议 | 探针 | 内容 |
|---|---|---|---|
| Claude Code | Anthropic Messages | K-CC1…8（22 个） | 完整请求回放（`?beta=true`、多值 `anthropic-beta`、三个 system 块含 billing header、11 个工具含 `mcp__` 与 Grep 的 `-A` 键、`context_management`、`metadata.user_id`）；thinking 十档（omitted / adaptive×6 档 effort / enabled+budget / disabled，low 与 max 做统计对比）；beta 值透传、新增 body 字段、每轮 effort 的空 system 标记、5 个 cache_control 断点（应失败）、归因块暗号 |
| Codex CLI | Responses | K-CX1…5（30 个） | 完整回放（`store:false`、typed input、developer 消息、`include` 加密推理、`client_metadata`、`session-id` 等头、apply_patch custom 语法工具 + 托管 web_search）；reasoning 十二档（含数字 effort、summary 三档）；9 个字段容忍度；5 种工具类型（custom lark/regex、web_search、namespace、tool_search）；无状态回放变体（推理被去掉 / 被篡改 / output 为数组） |
| opencode | Chat | K-OC1…6（24 个） | 完整回放（`stream_options.include_usage`、strict 工具、camelCase 参数）；`max_tokens` 字段；13 种 thinking 方言（`reasoning_effort` / `thinking` / `chat_template_kwargs` / `enable_thinking` / OpenRouter `reasoning` / 各种预算字段）；推理回放方式 real/empty/omit/as_text；`tool_choice` 四种；strict 工具定义 |
| pi | Chat + Anthropic | K-PI1…5（28 个） | 完整回放（read/write/edit(edits[])/bash/grep/find/ls）；9 种 `thinkingFormat`；developer / 多 system / 对话中 system 三种消息形状；tool 消息带 name；10 个非标准字段；Anthropic 路径（adaptive+display、enabled+budget、空签名回放、legacy fine-grained 头） |

引擎为此新增：typed Responses input、`max_tokens_field`、`reasoning_replay`（real/empty/omit/as_text）、`tool_result_name`、`tool_output: array`、`empty_signature` 变异、请求头改写检测（`anthropic-beta` 逐值比较）、更多网关指纹规则（OpenRouter `reasoning_details`、LiteLLM `thinking_blocks`、llama.cpp `timings` / `system_fingerprint`、DeepSeek serde 422、Claude Code 身份块 / billing header 被注入）。

### 真实 CLI 测试

在桌面客户端的「运行」页打开「真实 CLI 测试」，选择客户端和任务，再填写网关地址和模型，或选用已保存的目标。Claude Code 使用 Anthropic Messages，Codex CLI 使用 OpenAI Responses，opencode 和 pi 使用 OpenAI Chat Completions。

Apple Silicon 安装包自带 Linux 评测环境，通过 macOS 的 Virtualization.framework 启动临时虚拟机。应用通过虚拟机套接字将请求转发给所选网关。评测结束后释放工作区，密钥保存在宿主机。源码版的 Docker 评测入口按 [eval 指南](../eval/README.md) 使用。

两种运行方式共用 `eval/run_eval.mjs` 和任务定义。报告记录 CLI 版本、退出码、产物检查和 HTTP 请求。只有 CLI 成功退出、产物检查通过并收到成功的生成响应时，任务才计为通过。

### 探针新增字段（第 1 期引擎升级）

```yaml
samples: 3                       # 整个场景采样 k 次，用于统计型判定
expect_rate: 0.9                 # 至少这个比例的采样满足 expect
agent:                           # 多轮 agent 循环：模型调工具 → 模拟器回结果 → 再调……直到不再调用
  max_turns: 8
  sim:                           # 工具模拟器（确定性）：weather / calculator / search / fetch / read_file / bash / flaky / fail / echo / kv
    search_docs: { builtin: search, data: { docs: [...] } }
  reverse_results: true          # 并行结果按相反顺序回传
  then: [{ user: "追问", tools: [...] }]   # 模型给出最终回答后继续追加用户消息，可中途换工具集
  chain: previous_response_id    # Responses 链式续写
compare: { against: R1-effort-low, metric: reasoning, expect: greater, min_ratio: 1.25 }   # 跨探针统计对比
classify: schema | tool_name     # profile 探针：归类结果出现在矩阵里
mock_only: true                  # 只在 mock 上游目标上运行
expand: [{ key: ..., vars: {...} }]   # 模板展开：${var} 可替换为任意类型的值
request:
  tools_ref: research            # 引用 probes/_tools/<name>.yaml
  raw_tools: { openai_responses: [{ type: web_search }] }   # 各协议的原生/内置工具
  reasoning: { effort: high, mode: on|off, budget: 1024, summary: true }   # 协议无关的推理控制
  cache_system: true             # system 缓存断点
```

`expect` 新增：`schema_valid`、`reasoning_present`、`text_matches` / `text_not_matches` / `text_max_chars`、`called_tools`、`cached_min`、`server_tool`、`citations_min`、`body_has`、`headers_has`、`agent_done`、`turns_min` / `turns_max`、`stream_error`、`error_matches`。新标签 `PARAM_IGNORED` 表示"参数被接受却没有任何效果"。

## 可插拔架构：新能力不改核心代码

一个新功能（新模型代际带来的字段、工具类型、边界）要进入评测，只需要往 `packs/` 里加数据，不碰 `src/`。

```
packs/<名字>/
  pack.yaml            可选：name / vendor / description
  probes/**.yaml       探针（可用 $gen、limit、http、signals、capability）
  capabilities/*.yaml  能力清单（id、引入的模型代际、各部署面可用性、来源）
  profiles/*.yaml      来源档案（这个来源应当长什么样）
  plugin.mjs           可选：export default (api) => { api.registerGenerator(...); api.registerOp(...) }
```

包是自动发现的（`packs/`、环境变量 `GWPROBE_PACKS`、`--packs-dir`），`--packs a,b` / `--no-packs x` 选择。`gwprobe packs` 列出已加载的包。

**四种"零代码"扩展点**

| 想测什么 | 怎么加 |
|---|---|
| 某个新请求字段 / 新取值能不能过网关 | 官方 spec 更新后 `gwprobe spec-gen`，新字段自动生成接受度探针（见下）；或手写 `extra:` 探针 |
| 某个规模的上限（枚举 1000 项、图片 300 张、工具 128 个） | 一个 `limit:` 探针：`${n}` + 生成器，自动指数攀升 + 二分，收敛到"最大被接受的取值" |
| 非生成端点（/v1/models、count_tokens、batches、files） | `http:` 探针（method / path / body / headers） |
| 这个服务到底是谁家的 | `signals:` 抽特征，`profiles/*.yaml` 写规则，`gwprobe attribute` 排序 |

**生成器**（`{ $gen: 名字, 参数 }`，运行时展开）：`enum_values` `props` `names` `nested_schema` `anyof_branches` `tools` `tool_name` `messages` `seq` `string` `text` `images`（`count` / `w` / `h` / `bytes_target`）`pdf` `kv` `div` `system_blocks`……。YAML 表达不了的形态，在包的 `plugin.mjs` 里 `registerGenerator`。

**边界探针**例子（`packs/boundaries/probes/LIM-schema-enum-size.yaml`）：

```yaml
id: LIM-schema-enum-size
request:
  messages: [{ role: user, content: "Reply with the single word OK." }]
  response_format:
    name: pick
    strict: true
    schema:
      type: object
      properties: { v: { type: string, enum: { $gen: enum_values, count: "${n}", len: 6 } } }
      required: [v]
      additionalProperties: false
limit: { signal: schema.enum_size, min: 2, max: 5000, start: 50, verify: schema_valid }
```

几个设计要点：

- **只有"被明确拒绝"（400/413/422）才算边界**；429、5xx、连接被重置会退避重试，仍不确定就标 `inconclusive`，绝不把限流读成上限。
- **`verify`**：2xx 还不够。网关丢掉 `response_format` 后，枚举 5000 项也返回 200——`verify: schema_valid` 要求响应真的满足 schema，否则标"被忽略"。工具类边界同理（`verify: tool_call`）。
- 结果同时给出**最大通过值、最小被拒值、拒绝时的错误原文**。原文常带上限数字（"max 600 images per request, got 601"），本身就是来源指纹。
- 同一目标上的边界搜索串行执行（大请求体并发会让连接被重置，被误读成边界）。
- 与直连基线比较：网关更严 / 更松 / 根本没执行该限制，分别给出 `LIMIT_DIFF`。

**来源归属**（回答"这是不是 Claude、来自 Anthropic 官方还是 Bedrock / Vertex / Azure"）

1. 每次运行自动抽特征（响应 id 形状、工具调用 id 形状、响应头名与值的形状、usage 字段集、finish 原文、错误信封与措辞、SSE 语法）；探针也可以用 `signals:` 声明；limit 结果自动变成 `limit.*` 信号。
2. 档案（`profiles/*.yaml`）= 一组规则：信号 + 比较 + 权重，可标 `decisive`（不符即排除）、`verified`（是否对真实服务实测过）。
3. `attribute` 给出排序、命中 / 不符 / 缺失证据、支持度与覆盖率；**没有达到命名门槛时明说"不认识"**，而不是挑一个最像的。
4. 档案分两层：上游来源（模型 / 云）与中间层（LiteLLM / new-api / CLIProxyAPI）分开判定。
5. 文档里读来的规则一律 `verified: false`，报告里标 ◌，结论是"与文档描述一致"。用真实服务跑一次后 `gwprobe profile-from-run` 把稳定特征固化成 `verified: true` 的实测档案；加 `--layer gateway --minus-from <直连结果>` 则只学"相对直连多出来的特征"，也就是中间层自己的指纹。

**覆盖审计**

```bash
./specs/fetch.sh                                   # 刷新官方 spec（OpenAI / Anthropic 的官方 SDK 类型、Gemini discovery）
gwprobe spec-diff --openai-sdk specs/openai-sdk-types --gemini specs/gemini.json --anthropic-sdk specs/anthropic-sdk-types
gwprobe spec-diff … --check                        # CI：相对 spec_baseline.json 出现"新的未覆盖请求面"就失败
gwprobe spec-gen  --openai-sdk … --gemini … --anthropic-sdk …   # 沿类型树递归生成接受度探针（packs/auto）：嵌套字段、枚举每个取值、联合成员、beta 头
gwprobe coverage                                   # 能力清单 × 探针：区分"有语义探针"/"只有接受度探针"/"没有探针"
gwprobe lint                                       # 悬空的能力 / 探针引用、没有任何探针能产出的档案规则
```

`spec-gen` 沿官方类型树生成请求夹具和 `covers:` 声明。`spec-diff` 只把显式键计入声明覆盖，保留仅有文本匹配的缺口。JSON 报告的 `excluded` 逐项列出排除理由。直连与网关都拒绝自动探针时，运行结果以 `INCONCLUSIVE` 标识。`coverage` 另按实际判定条件统计带行为断言和仅有接受度请求的能力。

**mock 人格**（`<mock>/p/<名字>/…`）：`anthropic-1p`、`bedrock-claude`、`azure-foundry-claude`、`openai`、`azure-openai`。它们是**测试夹具**，数值来自厂商文档的假设；用来验证检测机制本身（边界搜索能否收敛到设定值、归属能否把夹具排第一、能否分开最容易混淆的一对），不能当作真实服务的描述。

## 已知的限制与待办

- 新探针已在 DeepSeek 上实测（Chat / Messages / Responses 三个接口）；**Gemini 原生协议只在 mock 上验证过**，没有真实 Gemini key，真实行为（尤其是 `thoughtSignature` 的 400 文案、流式分片）仍待核实。
- 多采样的统计判定只做了"均值比"：采样数少（默认 3）时会有噪声，样本不足时只报待定。DeepSeek 上的例子：reasoning effort 的 low 与 high 几乎无差别，只有 max 才明显更多（约 3 倍）。
- schema 矩阵的"官方参考"来自调研笔记，部分未经实测，不一致只记 S4。
- 还没做：录制后回放、请求头改写检测（`anthropic-beta` 被增删）、HTML 热力图与按客户端画像的加权兼容分、Responses WebSocket 与 Gemini Interactions 入站。

## 注意

- 代码里标了 `UNVERIFIED` 的规则尚未在真实上游实测（如 Anthropic 缺 `additionalProperties:false` 时是补上还是 400、OpenAI 的函数名正则、Responses 流是否发 `[DONE]`）。
- 黑盒无法区分"网关改写了请求"和"上游模型或路由变了"，指纹只是概率性信号。
- 对订阅转 API 类的中转站做高频探测，可能触发上游风控或违反条款。请确认有测试授权，并优先使用 `--max-cost zero` 与较低的 `--concurrency`。
- 报告里的请求头已脱敏；复现用的 curl 以 `$GWPROBE_KEY` 占位。
