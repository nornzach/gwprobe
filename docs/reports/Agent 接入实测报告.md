# Agent 接入实测报告：真实 Agent × 真实网关 × 同一个 DeepSeek 上游

本报告里的每一条结论都来自抓包或"任务产物是否正确"的文件判定，不引用文档、源码或记忆。凡是推断，会明确标注"推断"。
原始数据在 `gwprobe/eval/results/`，每个 run 一个目录（`tap.jsonl`、`upstream.jsonl`、`stdout.txt`、`workspace.json`、`meta.json`）。

## 一、实测范围与方法

**被测对象**（版本由镜像钉死，`/etc/agent-versions.txt`）：

| 类别 | 对象 | 版本 |
|---|---|---|
| Agent | Claude Code / Codex CLI / opencode / pi | 2.1.332 / 0.172.0 / 1.19.6 / 1.6.1 |
| 网关 | LiteLLM（`ghcr.io/berriai/litellm:main-stable`）、CLIProxyAPI（`eceasy/cli-proxy-api:latest`）、new-api（`calciumion/new-api:latest`） | LiteLLM 未取到版本号；CLIProxyAPI v8.1.7（commit 47f18e4）；new-api v1.0.0-rc.51 |
| 上游 | DeepSeek（`deepseek-flash`），同时用它的 Chat、Anthropic、Responses 三个端点 | — |

**拓扑**（两个抓包点都是原样转发并记录完整往返，含逐个 SSE 事件）：

```
Agent ──► 抓包点 A ──► [网关] ──► 抓包点 B ──► DeepSeek
          Agent 真实发出的请求    网关真实发往上游的请求
```

直连基线只有抓包点 A。Agent 进程只拿到占位 key，真实 key 只在抓包代理里。

**场景与判定**（只看最终文件状态）：`config-port`（读 config.json、写 port.txt）、`bugfix`（修好 unittest 且不许改测试文件）、
`count-lines`（统计行数写 summary.json）、`math`（推理题，答案 130，用于 thinking 档位）。

**每个网关有两条路线**：`ds-oai`（上游是 DeepSeek 的 Chat/Responses 端点，Anthropic 入站要由网关转换）和 `ds-anth`（上游是 DeepSeek 的 Anthropic 端点，仅 Claude Code 走，网关可以透传）。

**数量**：评测镜像共 397 次 Agent 运行（直连 70 次、直连重复采样 168 次、三个网关各 53 次，见 §四），另跑 gwprobe 的全部探针（207 个手写探针和 16 个由真实抓包生成的回放探针）。

## 二、四个 Agent 的线上请求（直连 DeepSeek 的实测）

### Claude Code 2.1.332（`-p` 非交互模式）

- 端点：`POST /v1/messages?beta=true`，流式。完成一个简单任务发 3–4 个请求。
- 请求体顶层字段：`model, messages, system, tools, metadata, max_tokens, thinking, context_management, output_config, stream`；`max_tokens` = 32000。
- 头：`user-agent: claude-cli/2.1.332 (external, sdk-cli)`、`x-app: cli`、`x-claude-code-session-id`、`x-stainless-*`、`anthropic-version: 2023-06-01`、
  `anthropic-beta: claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,mid-conversation-tool-changes-2026-07-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24`。
  鉴权头是 `authorization: Bearer`（因为评测里用的是 `ANTHROPIC_AUTH_TOKEN`，不是 Claude Code 自己的选择）。
- `system` 是 3 个块：①`x-anthropic-billing-header: cc_version=2.1.332.d86; cc_entrypoint=sdk-…`（74 字符，无 cache_control）；
  ②`You are a Claude agent, built on Anthropic's Claude Agent SDK.`（带 `cache_control: ephemeral`）；③ 6801 字符的系统提示（带 `cache_control: ephemeral`）。
- `metadata.user_id` 是 JSON 字符串：`{"device_id":"…","account_uuid":"","session_id":"…"}`。`context_management` = `{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]}`。
- **`messages` 里第 2 条就是 `role:"system"`**（内容是 `# Environment …` 环境信息），此后每个请求都保留在这个位置：
  `user, system, assistant(text+tool_use), user(tool_result…)`。并行工具调用的多个 `tool_result` 在同一条 user 消息里。
- 工具共 12 个：`Agent, Bash, Edit, ListAgents, Read, ReportFindings, ScheduleWakeup, Skill, ToolSearch, Workflow, DeferredToolPlaceholder, Write`（**没有 Glob、Grep**）。
- thinking：`{"type":"adaptive","display":"omitted"}` + `output_config:{"effort":"high"}`（默认）。

### Codex CLI 0.172.0

- 端点：只有 `POST /v1/responses`（所有 run 里没有出现 `/models` 请求），流式。
- 请求体顶层字段：`model, stream, input, tools, tool_choice, parallel_tool_calls, reasoning, store, include, prompt_cache_key, client_metadata`；没有 `instructions`，没有 `max_output_tokens`。
  `tool_choice:"auto"`、`parallel_tool_calls:true`、`store:false`、`include:["reasoning.encrypted_content"]`。
- `input` 首个请求：`message/developer, message/developer, message/user, message/user`。`client_metadata` 含 `session_id, thread_id, turn_id`。
- 头：`originator: codex_exec`、`user-agent: codex_exec/0.172.0 (Debian 12.0.0; aarch64) dumb (codex_exec; 0.172.0)`、`session-id`、`thread-id`、`x-client-request-id`、`x-codex-beta-features`、`x-codex-window-id`、`x-codex-turn-metadata`。
- 工具共 9 个：`function:exec_command, function:write_stdin, function:request_user_input, function:view_image, namespace:multi_agent_v1, function:get_goal, function:create_goal, function:update_goal, web_search`（**没有 `apply_patch`**）。
- 模型 `deepseek-flash` 不在它的目录里：stdout 出现 `Model metadata for deepseek-flash not found. Defaulting to fallback metadata; this can degrade performance and cause issues.`
- 默认不带 `reasoning.effort`，只带 `reasoning:{"summary":"auto"}`。

### opencode 1.19.6

- 端点：`POST /v1/chat/completions`，流式；顶层字段 `model, messages, tools, tool_choice, stream, stream_options, max_tokens`（32000，字段名是 `max_tokens`）、有时 `reasoning_effort`。`stream_options:{"include_usage":true}`。
- 头：`user-agent: opencode/1.19.6 ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4`、`x-opencode-session-id`、`x-session-affinity`、`x-session-id`。
- 工具共 10 个：`bash, edit, glob, grep, read, skill, task, todowrite, webfetch, write`；`read` 的路径参数叫 `filePath`（camelCase）。带工具的请求 `tool_choice:"auto"`。
- **每个任务的第一个请求是无工具的标题生成请求**（system 为 `You are a title generator…`），其 `reasoning_effort` 固定是 `"low"`，与用户选的档位无关；主请求在默认档位不带 `reasoning_effort`。

### pi 1.6.1

- 端点：`POST /v1/chat/completions`，流式；顶层字段 `model, messages, stream, stream_options, store, max_completion_tokens, tools, reasoning_effort`。
  `store:false`、`max_completion_tokens: 32000`、`reasoning_effort:"medium"`（默认档位就发）、`stream_options.include_usage:true`。
- 头：`user-agent: pi/1.6.1 (linux; node/v24.22.3; arm64)`、`x-stainless-*`。
- 工具共 4 个：`read, bash, edit, write`；`edit` 的参数是 `{path, edits:[{oldText,newText}]}` 数组形式。`tool` 角色消息只有 `role, content, tool_call_id`（没有 `name`）。

## 三、thinking 档位 → 线上字段 → 推理量

### 3.1 档位实际落到线上请求的什么字段（`math` 场景，首个带工具请求）

| Agent | 用户设置 | 线上请求里的 thinking/reasoning 字段 |
|---|---|---|
| Claude Code | 默认 | `thinking:{type:adaptive,display:omitted}` + `output_config:{effort:high}` |
| | `--effort low / medium / high / xhigh / max` | 同上，`output_config.effort` 依次为 `low / medium / high / xhigh / max` |
| | `MAX_THINKING_TOKENS=0` | **没有 `thinking` 字段**，`output_config:{effort:high}` 仍在 |
| | `MAX_THINKING_TOKENS=4000` | 与默认完全相同（没有 `budget_tokens`） |
| | `CLAUDE_CODE_DISABLE_THINKING=1` | **没有 `thinking` 字段**，`output_config:{effort:high}` 仍在 |
| Codex | 默认 | `reasoning:{summary:auto}`（无 effort） |
| | `model_reasoning_effort=minimal/low/medium/high/xhigh` | `reasoning:{effort:<同名>,summary:auto}` |
| opencode | `--variant low / medium / high` | 顶层 `reasoning_effort: low / medium / high` |
| | `--variant minimal` / `max` | **线上没有任何 reasoning 字段**（与默认请求相同） |
| pi | 默认 | `reasoning_effort:"medium"` |
| | `--thinking minimal / low / medium / high` | `reasoning_effort` 同名 |
| | `--thinking xhigh` / `max` | `reasoning_effort:"high"` |
| | `--thinking off` | **没有 `reasoning_effort` 字段** |

### 3.2 推理量（上游报告的 reasoning/thinking tokens，每个 run 所有请求求和；每档 n=8，全部通过）

`math` 场景本身推理量不大（每次约 60–300 tokens）；p 值是均值差的排列检验（20000 次）。

| Agent | 档位：均值 ± 标准差（n=8） |
|---|---|
| Claude Code | low 102±23；medium 178±63；high 128±52；xhigh 132±33；max 160±73；默认 141±35；`MAX_THINKING_TOKENS=0` 137±79；`DISABLE_THINKING=1` 143±46 |
| Codex | minimal 141±76；low 217±107；medium 170±60；high 155±51；xhigh 179±77；默认 210±106 |
| opencode | low 287±113；medium 273±97；high 294±64；`minimal`(线上无字段) 297±124；`max`(线上无字段) 221±77；默认 251±78 |
| pi | off 80±18；minimal 75±15；low 74±17；medium 89±14；high 87±14；xhigh 94±15；max 85±11；默认 94±15 |

样本里**可见的差异**（p<0.05）只有：Claude Code low vs max（102→160，p=0.047）、Claude Code 默认 vs low（141 vs 102，p=0.022）、pi low vs xhigh（74→94，p=0.022）、pi 默认 vs low（94 vs 74，p=0.019）。
其余两两比较 p 值都在 0.06–0.95，例如 Claude Code low vs high p=0.229，Codex low vs high p=0.166，opencode low vs high p=0.880。
**关闭类设置没有观测到效果**：Claude Code `MAX_THINKING_TOKENS=0`（137）与 `DISABLE_THINKING=1`（143）相对默认（141）p=0.93 / 0.91；pi `off`（80）仍有推理 tokens 且与 low 无差别（p=0.51）；请求里没有 thinking 字段时 DeepSeek 照常返回推理内容。

## 四、经网关的任务结果

| 路线 | runs | 通过 | 有非 2xx 的请求 |
|---|---|---|---|
| 直连 DeepSeek | 70（另有重复采样 168，全部通过） | 70/70 | 0 |
| LiteLLM · ds-oai（Chat/Responses 转换） | 41 | 40 | 6 个请求（1 个 run） |
| LiteLLM · ds-anth（Anthropic 透传） | 12 | 12 | 0 |
| CLIProxyAPI · ds-oai | 41 | 39 | 2 个请求（2 个 run） |
| CLIProxyAPI · ds-anth | 12 | 12 | 0 |
| new-api · ds-oai | 41 | 41 | 0 |
| new-api · ds-anth | 12 | 12 | 0 |

第一轮（还没有网关→上游抓包点时）与第二轮的失败集合**不完全一致**：第一轮失败 5 个（`cpa-anth-think`、`cpa-anth-tools` 各 1，以及下面三个稳定失败），第二轮 3 个。三个稳定失败：

1. `litellm-oai-claude-bugfix-default`（Claude Code，bugfix）：后 6 个请求全部 400，两轮都出现。
2. `cpa-oai-codex-math-minimal`、`cpa-oai-pi-math-minimal`：首个请求即 400。

### 4.1 稳定失败的证据

**LiteLLM + Claude Code（ds-oai 路线）**——客户端请求 #2 的 `messages` 是 `user, system, assistant[text+tool_use(Bash)], user[tool_result]`。
LiteLLM 发往上游（DeepSeek `/v1/responses`）的 `input` 类型序列：

```
请求 #1（200）：message, message, message
请求 #2（400）：message, message, message, function_call, message, function_call_output
上游报错：No tool output found for tool call call_00_ET_…
```

即在 `function_call` 和它的 `function_call_output` 之间多出了一个 `message` item；客户端那条 assistant 消息里 `text` 块在 `tool_use` 块之前，
而 LiteLLM 的 `input` 里 `function_call` 在这个 `message` 之前。后续 5 个请求（#3–#7）是同样的错误。
同样的请求用 gwprobe 回放（`KR-claude-bugfix-last`，把真实请求原样重放）在 LiteLLM ds-oai 上得到 400，在 ds-anth、CLIProxyAPI、new-api 上都是 200。

**CLIProxyAPI**：`level "minimal" not supported, valid levels: low, medium, high`（HTTP 400，来自网关本身，上游抓包点没有记录）。Codex 和 pi 的 `minimal` 档位触发；`xhigh` / `max` 没有被拒，而是变成 `high`（见 §五）。

### 4.2 LiteLLM 的 `UnsupportedParamsError` 取决于 User-Agent（单独测量）

同一个请求体 `{"model":"ds-oai","max_output_tokens":50,"input":"say hi","reasoning":{"effort":"high"}}` 发往 LiteLLM `/v1/responses`，只改 `User-Agent`：

| User-Agent | 结果 |
|---|---|
| `curl/8.7` | 400 `litellm.UnsupportedParamsError: deepseek-flash doesn't support reasoning.effort (its model cost map entry lacks supports_reasoning…)` |
| `opencode/1.19.6 …` | 400（同上） |
| `pi/1.6.1 …` | 400（同上） |
| `codex_exec/0.172.0 …` | 200 |
| `claude-cli/2.1.332 …` | 200 |

## 五、网关改写：Agent 发出的请求 vs 网关发往上游的请求（两个抓包点的差）

对 157 个有两个抓包点数据的 run，各取第一个带工具的请求比较：`max_tokens` 在所有路线都原样（32000→32000，Codex 无该字段）；工具名与数量只有一处变化——CLIProxyAPI 的 Codex 路线（见 §5.2）。

### 5.1 Claude Code 的 thinking（入站 Anthropic Messages）

| 路线 | 入站→上游 | 客户端 `thinking`+`output_config.effort` → 上游字段 |
|---|---|---|
| LiteLLM ds-anth（透传） | anthropic→anthropic | `low→thinking:{enabled,budget_tokens:1024}`；`medium→2048`；`high→4096`；`xhigh→8192`；`max→16384`；`output_config` 被去掉。**客户端没发 thinking 的两档（`MAX_THINKING_TOKENS=0`、`DISABLE_THINKING=1`）上游也被加上了 `thinking:{enabled,budget_tokens:4096}`** |
| LiteLLM ds-oai | anthropic→**responses** | 上游只有 `include:["reasoning.encrypted_content"]`，**没有任何 effort/reasoning 字段**（所有档位一样） |
| CLIProxyAPI ds-anth（透传） | anthropic→anthropic | 客户端带 `thinking` 时：上游 `thinking` 和 `output_config` **都被去掉**（所有 effort 档）；客户端没带 `thinking`、只带 `output_config` 时：上游原样保留 `output_config:{effort:high}` |
| CLIProxyAPI ds-oai | anthropic→chat | `reasoning_effort`：`low→low`，`medium→medium`，`high→high`，`xhigh→high`，`max→high`；客户端没带 thinking 的两档也得到 `reasoning_effort:"high"` |
| new-api ds-anth（透传） | anthropic→anthropic | `thinking` 与 `output_config` **完全原样**（含 `display:"omitted"`、`xhigh`、`max`） |
| new-api ds-oai | anthropic→chat | `reasoning_effort` 等于 `output_config.effort`，**包括 `xhigh`、`max` 原样**；没带 thinking 的两档也是 `reasoning_effort:"high"` |

### 5.2 Codex（入站 Responses）

| 路线 | 入站→上游 | `reasoning` 字段变化 |
|---|---|---|
| LiteLLM | responses→responses | 默认档：`{summary:auto}` 原样保留；**带 effort 的所有档位（minimal…xhigh）上游里整个 `reasoning` 被去掉，只剩 `include`** |
| CLIProxyAPI | responses→**chat** | `reasoning_effort`：`low/medium/high` 同名，`xhigh→high`，`minimal→网关 400`；默认档无字段 |
| new-api | responses→responses | `reasoning` 对象完全原样（含 `xhigh`、`minimal`、`summary`） |

**CLIProxyAPI 的工具改写（Codex 路线，8 个 run 全部一致）**：客户端 9 个工具 → 上游 12 个。`namespace` 类型的 `multi_agent_v1` 被展开成 5 个扁平函数工具 `multi_agent_v1__spawn_agent / __send_input / __resume_agent / __wait_agent / __close_agent`；托管工具 `web_search` 不在上游请求里。

### 5.3 opencode / pi（入站 Chat）

三个网关对 `reasoning_effort` 都是原样转发（chat→chat），`low/medium/high/minimal`（仅 pi）都与客户端一致；opencode `minimal/max` 和 pi `off` 在客户端就没有字段，网关也没有加。

## 六、gwprobe 全探针经网关（DeepSeek 直连快照为基线）

在六个目标上跑了全部探针（`ds-oai` 目标 376 次运行，`ds-anth` 目标 116 次运行；mock 专用探针被跳过）。下表统计"DeepSeek 直连成功、网关返回非 2xx"的运行：

| 目标 | DeepSeek 成功且网关也成功 | DeepSeek 成功但网关失败 | DeepSeek 拒绝但网关接受 |
|---|---|---|---|
| litellm-oai | 239 | 64 | 1 |
| litellm-anth | 106 | 1 | 0 |
| cpa-oai | 279 | 24 | 3 |
| cpa-anth | 107 | 0 | 1 |
| newapi-oai | 302 | 1 | 1 |
| newapi-anth | 106 | 1 | 0 |

网关失败的原因（按条数）：

- **litellm-oai**：49 条 `UnsupportedParamsError: deepseek-flash doesn't support reasoning.effort`（涉及 Responses/Anthropic 入站的 reasoning 探针）；5+1 条 `Invalid json schema: …`（`SM` schema 矩阵，经 Anthropic 入站转换）；4 条 `openai does not support parameters: ['thinking']`；1 条 `['verbosity']`；1 条 `Missing required parameter: 'max_tokens'`；1 条真实回放的 `No tool output found …`；1 条 `count_tokens` 404。
- **cpa-oai**：21 条 `This response_format type is unavailable now`（结构化输出 `json_schema` 探针：`E4` 和 `SM` 系列，经转换到 Chat 后被上游拒绝；同样的探针在 DeepSeek 直连的 Anthropic/Responses 端点成功）；3 条 `level "minimal" not supported`。
- **new-api**：两条路线各 1 条，都是 `POST /v1/messages/count_tokens` 返回 404 `Invalid URL`。
- **litellm-anth**：1 条 `Missing required parameter: 'max_tokens'`（`F2` 探针故意不带 max_tokens；DeepSeek 直连 Anthropic 端点接受，LiteLLM 返回 400）。
- 网关接受而 DeepSeek 拒绝：`T4-anthropic-builtin-client-tool`（LiteLLM、CLIProxyAPI、new-api 的 oai 路线都接受 `bash_20250124` 类型的工具，DeepSeek 直连返回 422）；CLIProxyAPI oai 还接受了 `P6-tool-name-len129` 和 `K-CX4-tooltype-custom-regex-grammar`；CLIProxyAPI anth 接受了 `R3-effort-bogus`（非法 effort 枚举）。

**真实流量回放**（把直连抓到的 16 个真实请求原样重放；`KR-*`）：除上面 LiteLLM 的 `KR-claude-bugfix-last` 返回 400 外，其余在 6 个目标上全部返回 200；基线对比里多处 `tool call 数不同`，这是单样本下模型输出本身的随机差异，不能当作网关改写。

## 七、前一份调研报告里的说法，实测核对

| 此前的说法（来源：调研笔记） | 实测 |
|---|---|
| Claude Code 对未知模型 id 默认发 `thinking:{type:adaptive}` | 证实（`display` 为 `omitted`） |
| `MAX_THINKING_TOKENS=0` → `thinking:{type:"disabled"}` | **不成立**：这个版本的线上请求里完全没有 `thinking` 字段 |
| `MAX_THINKING_TOKENS=N` → `thinking:{enabled,budget_tokens:N}` | **不成立**（至少在默认的 adaptive 档位）：`4000` 的请求与默认相同 |
| Claude Code 发 `context_management`、`metadata.user_id`（JSON 字符串）、billing header 块、`x-app: cli` | 证实 |
| Claude Code 在 messages 里夹 `role:"system"` | 证实（环境信息，而且从第一个请求起就在） |
| Claude Code 有 Glob/Grep 工具 | **不成立**：这个版本 `-p` 模式下没有；工具有 12 个，含 `ListAgents, ReportFindings, ScheduleWakeup, Workflow, DeferredToolPlaceholder` |
| Codex 只走 Responses、`store:false`、带加密推理 include、`tool_choice:auto` | 证实 |
| Codex 发 `apply_patch` 自定义工具 | **本次没有观察到**：9 个工具里没有 `apply_patch`（模型不在其目录里，stdout 有 metadata not found 警告） |
| Codex 会请求 `/models?client_version=` 目录 | **本次没有观察到** `/models` 请求 |
| opencode 用 `max_tokens`（DeepSeek 主机）、`stream_options.include_usage`、strict 工具 | `max_tokens` 与 `stream_options` 证实；**strict 不成立**：工具对象只有 `type` 和 `function:{name,description,parameters}`，没有 `strict` 字段 |
| pi 默认档位 medium，xhigh/max 在不支持的模型上降到 high | 证实（对 `deepseek-flash` 的自定义模型配置） |
| LiteLLM 对 Claude Code / Codex 的请求按 User-Agent 放宽 `drop_params` | 证实（§4.2） |
| LiteLLM 的 effort→budget 表：low 1024 / medium 2048 / high 4096 / xhigh 8192 / max 16384 | 证实（§5.1 透传路线） |
| new-api 的 `/v1/messages/count_tokens` 返回 404 | 证实 |
| CLIProxyAPI 对超出的 effort 降到 high；对低于最低档的会报错 | 证实：`xhigh/max→high`，`minimal` → 400 |
| 各网关"同样的 high 差 6 倍以上"（LiteLLM 4096 / CLIProxyAPI 24576 / OpenRouter 与 new-api 25600） | **只能证实 LiteLLM 的 4096 和它的完整表**；本次在 CLIProxyAPI 与 new-api 上没有走到手动预算路线（它们对 DeepSeek 走的是 `reasoning_effort` 或原样透传），所以这几个预算数字没有被实测，OpenRouter 没有测 |

## 八、局限（没有测到的和需要谨慎看待的）

- **没有测 OpenRouter、sub2api、vLLM、SGLang、llama.cpp**：OpenRouter 需要外部服务与 key；sub2api 需要账号池；本地推理服务需要模型权重和 GPU。它们的行为在本报告里没有数据。
- **上游只有 DeepSeek**：所有"网关怎么翻译"的结论只对"上游是 DeepSeek"成立；上游换成真正的 Claude 或 OpenAI 时，网关的分支可能不同（例如 LiteLLM 对 `anthropic/` 与 `openai/` 的处理本身就不同，本报告的两条路线已经体现了这一点）。
- **推理量统计量很小**：`math` 题的推理只有约 100–300 tokens，每档 n=8；"没有观察到差异"不等于"没有差异"。
- **模型输出有随机性**：同一场景两次跑失败集合不完全相同（见 §四）；gwprobe 的基线差分是单样本，`tool call 数不同` 之类需要多样本才能判断。
- **new-api 的第一次 gwprobe 全量运行被额度耗尽污染**（后半段返回 403 `Insufficient user quota`）；该次结果已丢弃，new-api 的目标在加额度后重跑（§六的数字来自重跑）。Agent 评测阶段没有出现 403。
- **LiteLLM 的版本号没有取到**；CLIProxyAPI 与 new-api 的版本取自容器自己的输出。镜像用的是 `latest` / `main-stable` 标签，结果对应 2026-11-26 拉取的镜像。
- 第一轮网关评测因为脚本漏传环境变量，**没有网关→上游抓包点的数据**，已作废重跑（原始 run 保存在 `eval/results/run1-no-upstream/`，仅用于对比失败集合的稳定性）。

## 九、复现

```bash
cd gwprobe
docker build -f eval/Dockerfile.base -t gwprobe-agents-base eval && docker build -f eval/Dockerfile -t gwprobe-eval eval
eval/run.sh eval/results/direct --agents claude,codex,opencode,pi --scenarios config-port,bugfix,count-lines --label direct
node eval/analyze.mjs eval/results/direct          # 任务结果 / 线上请求形状 / thinking 字段 / 网关改写
node eval/stats.mjs eval/results/stat-*            # 推理量分布与排列检验
```

网关的启动、第二个抓包点与完整评测脚本见 `eval/README.md` 与 `eval/run_gateway.sh`。
